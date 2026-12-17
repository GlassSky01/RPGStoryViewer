"""用项目自带的 Chrome 客户端检验完整 UI、存档和播放器消息。不需要游戏素材。"""

import os
import socket
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from stage import custom_graphs, server
from stage.cdp import Browser


PLAYER = b"""<!doctype html><script>
window.requests = [];
window.emit = (kind, req = requests.at(-1), extra = {}) => {
  parent.postMessage({type:'stage',kind,node:req.id,requestId:req.options.requestId,...extra}, '*');
};
window.stagePause = paused => { window.paused = paused };
window.stageGo = (id, auto, options) => {
  requests.push({id,auto,options});
  emit('ready');
};
window.stageEndPlaylist = () => {};
parent.postMessage({type:'stage',kind:'booted'}, '*');
</script>"""


class Handler(server.Handler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path.startswith('/game/__stage.html'):
            return self._bytes(PLAYER, 'text/html')
        if self.path.startswith('/api/pending'):
            return self._json({'ok': True, 'total': 0, 'done': 0, 'pending': [], 'hasBase': True})
        return super().do_GET()


@unittest.skipUnless(os.getenv('STAGE_BROWSER_TESTS') == '1', '设置 STAGE_BROWSER_TESTS=1 运行无头浏览器测试')
class BoardBrowserTests(unittest.TestCase):
    def test_editor_and_player(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        game = {'id': 'test', 'www': root, 'root': root, 'staged': True}
        nodes = [
            {'id': key, 'title': key, 'kind': 'talk', 'source': {'map': 1, 'event': i + 1},
             'pos': {'x': i, 'depth': i}, 'lines': [{'t': ['text ' + key]}]}
            for i, key in enumerate(['a', 'a-c1', 'b', 'c'])
        ]
        nodes[0]['source']['choice'] = {'targets': {'0': 'a-c1'}}
        nodes[1]['source']['choiceParent'] = 'a'
        graph = {'nodes': nodes, 'game': {'title': 'Demo'},
                 'edges': [{'from': 'a', 'to': 'a-c1', 'kind': 'branch', 'label': 'choice'}]}
        state = patch.multiple(server.State, graph=graph, game=game, states={}, _index=server.GraphIndex({}))
        state.start()
        self.addCleanup(state.stop)
        server_app = server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.addCleanup(server_app.server_close)
        worker = threading.Thread(target=server_app.serve_forever, args=(.02,), daemon=True)
        worker.start()
        self.addCleanup(worker.join, 2)
        self.addCleanup(server_app.shutdown)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        browser = Browser(1320, 820, port=port)
        self.addCleanup(browser.close)
        url = 'http://127.0.0.1:%d/' % server_app.server_port

        def run(script):
            result = browser.eval(r"""(async () => {
              const by = id => document.getElementById(id);
              const click = id => by(id).click();
              const card = id => document.querySelector('.node[data-id="'+id+'"]')
                .dispatchEvent(new MouseEvent('click',{bubbles:true}));
              const wait = async fn => {
                for (let n=0; n<300; n++) {
                  if (fn()) return;
                  await new Promise(r => setTimeout(r,10));
                }
                throw Error('timeout '+fn);
              };
              const expect = (v,msg) => { if(!v) throw Error(msg) };
              try {
                await wait(()=>by('board-switch')&&!by('board-switch').disabled);
                const state = window.__stageState;
                const change = id => { by('board-switch').value=id; by('board-switch').onchange() };
                """ + script + """
                return 'ok';
              } catch(e) { return String(e.stack || e) }
            })()""", await_promise=True)
            self.assertEqual(result, 'ok')

        browser.goto(url)
        run(r"""
          expect(state.edges.length===1,'initial graph');
          click('board-create');by('board-name').value='My graph';click('board-confirm');
          expect(!state.nodes.length && !state.edges.length,'empty');
          click('board-first');click('source-all');click('source-confirm');
          expect(state.nodes.length===4 && !state.edges.length,'independent nodes');
          click('queue-add');
          for(const id of ['a','a','b','a-c1','b'])card(id);
          expect(!state.sel && by('panel').classList.contains('hide'),'no preview during edit');
          click('queue-done');
          const items = by('queue-items').children;
          items[4].querySelector('.up').click();
          items[2].querySelector('.remove').click();
          expect(state.custom.playlist.join()==='a,a,b,a-c1','order and single removal');
          expect([...document.querySelectorAll('.route-label text')].map(t=>t.textContent).join()==='1,2,3','labels');
          expect(document.querySelector('.route-arrow[data-from="a"][data-to="a"]'),'self loop');

          click('queue-play');
          const win = by('player').contentWindow;
          await wait(()=>win.requests?.length===1);
          const first=win.requests[0];
          expect(first.auto && first.options.independent && first.options.playlist,'playlist flags');
          expect(!document.querySelector('.choice-link'),'no initial links in custom preview');
          win.emit('choice',first,{target:'a-c1'});
          win.emit('end',first);
          win.emit('end',first);
          await wait(()=>win.requests.length===2);
          expect(win.requests[1].id==='a','duplicate first end ignored');
          expect(win.requests[1].options.requestId!==first.options.requestId,'unique request');
          click('queue-play');
          expect(win.paused,'pause');
          win.emit('end');
          await new Promise(r=>setTimeout(r,40));
          expect(win.requests.length===2,'no advance on pause');
          click('pause');
          await wait(()=>win.requests.length===3);
          expect(win.requests[2].id==='b','resume advances once');
          win.emit('end');
          await wait(()=>win.requests.length===4);
          win.emit('end');
          await wait(()=>by('queue-stop').disabled);
          expect(win.requests.map(r=>r.id).join()==='a,a,b,a-c1','play to last');
          click('close');
          change('');
          expect(state.edges.length===1 && document.querySelector('.edge.branch'),'restore initial edges');
          card('a');
          await wait(()=>win.requests.length===5);
          expect(!win.requests.at(-1).options.independent,'original mode');
          win.emit('choice',win.requests.at(-1),{target:'a-c1'});
          await wait(()=>state.sel==='a-c1');
          change(by('board-switch').options[1].value);
          await wait(()=>by('board-save').textContent==='已保存');
        """)
        browser.goto(url)
        run(r"""
          change(by('board-switch').options[1].value);
          expect(state.custom.playlist.join()==='a,a,b,a-c1','persisted');
          click('queue-play');
          const win = by('player').contentWindow;
          await wait(()=>win.requests?.length===1);
          click('board-remove');
          expect(by('board-dialog').open,'confirm removing both instances of a');
          win.emit('end');
          await wait(()=>win.requests.length===2);
          win.emit('end');
          await wait(()=>win.requests.length===3);
          click('board-confirm');
          expect(state.custom.playlist.join()==='b,a-c1' && !state.byId.a,'cascade only deleted card');
          expect(state.sel==='b' && by('queue-items').firstChild.classList.contains('current'),'keep current item');
          expect(document.querySelector('.route-arrow[data-from="b"][data-to="a-c1"]'),'remaining edge');
          click('queue-stop');
          await wait(()=>by('board-save').textContent==='已保存');
        """)
        saved = custom_graphs.read(root / '.stage', server.State.index().nodes)['graphs'][0]
        self.assertEqual(saved['nodes'], ['a-c1', 'b', 'c'])
        self.assertEqual(saved['playlist'], ['b', 'a-c1'])
        self.assertEqual(len(server.State.graph['edges']), 1)
