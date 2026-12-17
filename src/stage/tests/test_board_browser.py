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
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = self.root = Path(temp.name)
        game = {'id': 'test', 'www': root, 'root': root, 'staged': True}
        nodes = [
            {'id': key, 'title': key, 'kind': 'talk', 'source': {'map': 1, 'event': i + 1},
             'pos': {'x': i, 'depth': i}, 'lines': [{'t': ['text ' + key]}]}
            for i, key in enumerate(['a', 'a-c1', 'b', 'c'])
        ]
        nodes[0]['source']['choice'] = {'targets': {'0': 'a-c1'}}
        nodes[0]['lines'].extend({'t': ['Line %d' % i]} for i in range(30))
        nodes[0]['lines'].append({'t': ['Look for ', 'the clue']})
        nodes[1]['source']['choiceParent'] = 'a'
        nodes[2].update(kind='scene', group=['b', 'c'])
        nodes[3].update(kind='scene', rep='b', hidden=True)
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
        self.browser = Browser(1320, 820, port=port)
        self.addCleanup(self.browser.close)
        self.url = 'http://127.0.0.1:%d/' % server_app.server_port

    def run_page(self, script):
        self.browser.goto(self.url)
        result = self.browser.eval(r"""(async () => {
              const by = id => document.getElementById(id);
              const click = id => by(id).click();
              const card = id => {
                const target = document.querySelector('.node[data-id="'+id+'"]');
                for (const type of ['mousedown','mouseup','click'])
                  target.dispatchEvent(new MouseEvent(type,{bubbles:true,buttons:type==='mousedown'?1:0}));
              };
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

    def test_editor_and_player(self):
        self.run_page(r"""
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
        self.run_page(r"""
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
        saved = custom_graphs.read(self.root / '.stage', server.State.index().nodes)['graphs'][0]
        self.assertEqual(saved['nodes'], ['a-c1', 'b', 'c'])
        self.assertEqual(saved['playlist'], ['b', 'a-c1'])
        self.assertEqual(len(server.State.graph['edges']), 1)

    def test_visual_picker(self):
        self.run_page(r"""
          const query = (id, text) => {
            by(id).value = text;
            by(id).dispatchEvent(new Event('input'));
          };
          const find = text => query('source-q', text);
          const scene = id => document.querySelector('.node[data-id="'+id+'"]');
          const pick = id => scene(id).querySelector('.source-mark')
            .dispatchEvent(new MouseEvent('click',{bubbles:true}));
          const count = () => Number(by('source-count').textContent);
          const wrap = by('graphwrap');
          const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
          const mouse = (target, type, x, y, ctrlKey=false) => target.dispatchEvent(
            new MouseEvent(type,{clientX:x,clientY:y,ctrlKey,bubbles:true,buttons:type==='mouseup'?0:1}));

          query('q','original'); click('f-scene');
          const camera = JSON.stringify(state.view), layout = state.cardPositions;
          click('board-create'); by('board-name').value='Scenes'; click('board-confirm');
          const graph = state.custom, hash = location.hash;
          click('board-first');
          expect(state.picking && !state.custom && layout===state.cardPositions,'reuse initial layout');
          expect(document.querySelector('.edge.branch') && by('source-target').textContent==='Scenes','source and target');
          expect(by('source-confirm').disabled && !graph.nodes.length,'empty draft');
          click('f-branch');
          expect(by('source-items').children.length===1 && scene('b').classList.contains('dim'),'filter cards and results');
          find('CLUE');
          expect(document.querySelector('.source-copy small mark').textContent==='clue','matched excerpt');
          document.querySelector('.source-copy').click();
          const win = by('player').contentWindow;
          await wait(()=>win.requests?.length===1);
          expect(!win.requests[0].options.independent && !count() && state.sel==='a','preview without adding');
          expect(by('text').textContent.includes('the clue') && document.querySelector('.choice-link'),'full dialogue');
          expect(by('text').scrollTop>0 && by('text').querySelector('mark')?.textContent==='clue','reveal match');
          find('for the');
          expect(by('text').querySelector('mark')?.textContent.includes('the clue'),'cross-line hit');
          find('');
          expect(!by('text').querySelector('mark') && win.requests.length===1,'update without replaying');
          find('CLUE');
          click('source-current');
          expect(count()===1 && scene('a').classList.contains('picked') && !graph.nodes.length,'preview to draft');
          win.emit('choice',win.requests[0],{target:'a-c1'});
          await wait(()=>state.sel==='a-c1');
          expect(count()===1 && by('source-current').getAttribute('aria-pressed')==='false','follow choice only');
          click('source-current'); click('source-selected');
          expect(count()===2 && by('source-items').children.length===2 && !by('source-q').value,'review draft');
          click('source-browse');
          expect(by('source-q').value==='CLUE' && state.filter==='branch','restore search');
          click('close');
          expect(count()===2 && !state.sel && location.hash===hash,'close preview keeps picks and board URL');
          click('source-cancel');
          expect(state.custom===graph && !graph.nodes.length && !state.picking && !by('board-empty').hidden,'cancel');

          click('board-add');
          expect(!count() && !by('source-q').value && state.filter==='all','new selection');
          card('a'); document.querySelector('.choice-link').click();
          expect(state.sel==='a-c1' && !count(),'navigate from card and dialogue');
          pick('a');
          expect(count()===1 && state.sel==='a-c1','plus only selects');
          pick('a');
          expect(!count(),'toggle off');
          mouse(scene('a'),'mousedown',350,260,true); mouse(scene('a'),'mouseup',350,260,true);
          expect(count()===1 && state.sel==='a-c1' && !scene('a-c1').classList.contains('picked'),'ctrl-click');
          await frame();
          const locationPicker = scene('b').querySelector('.gsel');
          locationPicker.value = 'c'; locationPicker.dispatchEvent(new Event('change'));
          expect(state.sel==='c' && scene('b').querySelector('.nid').textContent==='c','concrete location');
          pick('b');
          expect(count()===2 && document.querySelector('.source-row[data-id="c"] input').checked,'actual ID');
          click('source-confirm');
          expect(state.custom===graph && graph.nodes.join()==='a,c' && !state.edges.length,'independent cards');
          expect(!state.sel && !document.querySelector('.source-mark') && !document.querySelector('.edge.branch'),'leave preview');
          click('queue-add'); card('c'); card('a'); click('queue-done');
          expect(graph.playlist.join()==='c,a','prepare playlist');
          query('q','custom');
          wrap.dispatchEvent(new WheelEvent('wheel',{deltaY:-1,clientX:500,clientY:400}));
          const positions = JSON.stringify(graph.positions), view = JSON.stringify(state.view);
          click('board-add');
          expect(scene('a').classList.contains('in-board') && !scene('b').classList.contains('in-board'),'only exact ID locked');
          find('c');
          expect(scene('b').querySelector('.gsel').value==='c' && !state.sel,'exact ID targets the merged location');
          by('source-q').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
          expect(state.sel==='c' && by('source-current').disabled && scene('b').classList.contains('in-board'),'existing preview');
          pick('b');
          expect(!count(),'prevent duplicates');
          click('close'); find(''); click('fit'); await frame(); await frame();
          const r = wrap.getBoundingClientRect();
          mouse(wrap,'mousedown',r.left+1,r.top+1,true);
          mouse(wrap,'mousemove',r.right-1,r.bottom-1,true); mouse(wrap,'mouseup',r.right-1,r.bottom-1,true);
          expect(count()===1 && scene('a-c1').classList.contains('picked'),'box adds unpicked locations');
          click('source-clear');
          expect(!count() && by('source-confirm').disabled,'clear draft');
          mouse(scene('a'),'mousedown',400,300); mouse(scene('a'),'mousemove',480,310); mouse(scene('a'),'mouseup',480,310);
          expect(!Object.keys(state.moved).length,'drag pans instead of editing layout');
          click('source-cancel');
          expect(JSON.stringify(graph.positions)===positions && JSON.stringify(state.view)===view,'restore custom canvas');
          expect(graph.playlist.join()==='c,a','preserve playlist ' + graph.playlist.join());
          expect(by('q').value==='custom','preserve search ' + by('q').value);
          await wait(()=>by('board-save').textContent==='已保存');
          change('');
          expect(layout===state.cardPositions && JSON.stringify(state.view)===camera,'restore initial camera');
          expect(state.groups.b.sel==='b' && by('q').value==='original' && state.filter==='scene','restore initial selection');
        """)
        saved = custom_graphs.read(self.root / '.stage', server.State.index().nodes)['graphs'][0]
        self.assertEqual(saved['nodes'], ['a', 'c'])
        self.assertEqual(saved['playlist'], ['c', 'a'])

    def test_picker_paging_and_viewport(self):
        server.State.graph['nodes'].extend(
            {'id': 'map'+str(i), 'title': 'Scene '+str(i), 'kind': 'talk',
             'source': {'map': 2, 'event': i}, 'pos': {'x': i, 'depth': 0}, 'lines': [{'t': ['Story']}]}
            for i in range(1, 321)
        )
        self.run_page(r"""
          const frame = () => new Promise(resolve=>requestAnimationFrame(resolve));
          const search = text => {
            by('source-q').value=text;
            by('source-q').dispatchEvent(new Event('input'));
          };
          const preview = () => by('source-q').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
          const escape = () => by('source-q').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
          const selectedCard = () => document.querySelector('.node[data-id="map320"].picked');
          click('board-create'); by('board-name').value='Many scenes'; click('board-confirm');
          click('board-add'); await frame(); await frame();
          expect(document.querySelectorAll('.source-mark').length<state.vis.length,'only render visible cards');
          search('map'); click('source-next');
          const row = by('source-items').firstElementChild;
          const picked = row.dataset.id;
          row.querySelector('input').click();
          by('source-items').scrollTop=300;
          click('source-selected');
          expect(by('source-items').children.length===1,'draft from page two');
          click('source-browse');
          expect(by('source-q').value==='map' && by('source-page').textContent.startsWith('2 /') &&
            by('source-items').scrollTop===300 && by('source-items').firstElementChild.dataset.id===picked,'restore page');
          search('map320'); preview(); click('source-current'); await wait(selectedCard);
          const camera = JSON.stringify(state.view);
          click('fit'); await frame(); await frame();
          expect(!selectedCard() && !by('graph-edges').hidden,'zoom out to overview');
          preview(); await wait(selectedCard);
          expect(JSON.stringify(state.view)===camera,'locate card and restore check mark');
          search(''); escape();
          expect(!state.sel && state.picking && by('source-count').textContent==='2','escape closes just the preview');
          click('source-confirm');
          expect(state.custom.nodes.join()===picked+',map320' && !state.edges.length,'commit from multiple pages');
          click('board-add'); escape();
          expect(!state.picking && state.custom.nodes.length===2,'escape returns to custom graph');
          await wait(()=>by('board-save').textContent==='已保存');
        """)
