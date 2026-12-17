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
window.stagePlay = playing => emit('play', requests.at(-1), {playing});
window.stageGo = (id, auto, options) => {
  requests.push({id,auto,options});
  emit('ready');
  if (auto) stagePlay(true);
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
          expect(items[0].getBoundingClientRect().top>items[4].getBoundingClientRect().top,'first item at the bottom');
          expect(items[0].querySelector('.down').disabled && items[4].querySelector('.up').disabled,'visual limits');
          items[4].querySelector('.down').click();
          items[2].querySelector('.remove').click();
          expect(state.custom.playlist.join()==='a,a,b,a-c1','order and single removal');
          expect([...document.querySelectorAll('.route-label text')].map(t=>t.textContent).join()==='1,2,3','labels');
          expect(document.querySelector('.route-arrow.route-entry[data-to="a"]'),'entry arrow');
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
          click('queue-pause');
          expect(win.paused && by('queue-play').textContent==='停止' && by('play').textContent==='停止','pause keeps stop');
          expect(by('queue-pause').textContent==='继续' && by('pause').textContent==='继续','pause both panels');
          win.emit('end');
          await new Promise(r=>setTimeout(r,40));
          expect(win.requests.length===2,'no advance on pause');
          click('pause');
          await wait(()=>win.requests.length===3);
          expect(win.requests[2].id==='b','resume advances once');
          win.emit('end');
          await wait(()=>win.requests.length===4);
          win.emit('end');
          await wait(()=>by('queue-pause').disabled);
          expect(by('queue-play').textContent==='播放' && by('play').textContent==='播放','reset after playing');
          expect(win.requests.map(r=>r.id).join()==='a,a,b,a-c1','play to last');
          click('close');
          change('');
          expect(state.edges.length===1 && document.querySelector('.edge.branch'),'restore initial edges');
          card('a');
          await wait(()=>win.requests.length===5);
          expect(!win.requests.at(-1).options.independent,'original mode');
          expect(by('play').textContent==='播放','initial graph label');
          click('play'); click('pause');
          expect(by('play').textContent==='停止' && !by('play').disabled && by('pause').textContent==='继续','independent controls');
          click('play'); click('pause');
          expect(by('play').textContent==='播放' && by('pause').textContent==='暂停','return to manual');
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
          click('queue-play');
          expect(by('queue-pause').disabled && !state.sel,'stop by toggling play');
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
          const preview = id => scene(id).querySelector('.source-play')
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
          expect(count()===1 && !state.sel && by('panel').classList.contains('hide'),'row only adds');
          document.querySelector('.source-copy').click();
          document.querySelector('.source-row-play').click();
          const win = by('player').contentWindow;
          await wait(()=>win.requests?.length===1);
          expect(win.requests[0].auto && !win.requests[0].options.independent && !count() && state.sel==='a','play without adding');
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
          const before = win.requests.length;
          card('a');
          expect(count()===1 && !state.sel && win.requests.length===before,'card selects without preview');
          card('a'); await frame();
          const bounds = scene('a').querySelector('rect').getBoundingClientRect();
          const play = scene('a').querySelector('.source-play').getBoundingClientRect();
          expect(play.bottom<=bounds.top && play.left>bounds.right-40,'play above top right corner');
          preview('a');
          expect(win.requests.at(-1).auto && state.sel==='a' && !count(),'button plays without selecting');
          document.querySelector('.choice-link').click();
          expect(state.sel==='a-c1' && !count(),'navigate from card and dialogue');
          card('a');
          expect(count()===1 && state.sel==='a-c1','card does not interrupt the preview');
          card('a');
          expect(!count(),'toggle off');
          mouse(scene('a'),'mousedown',350,260,true); mouse(scene('a'),'mouseup',350,260,true);
          expect(count()===1 && state.sel==='a-c1' && !scene('a-c1').classList.contains('picked'),'ctrl-click');
          await frame();
          const locationPicker = scene('b').querySelector('.gsel');
          locationPicker.value = 'c'; locationPicker.dispatchEvent(new Event('change'));
          expect(state.sel==='a-c1' && scene('b').querySelector('.nid').textContent==='c','change location without playback');
          card('b');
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
          expect(!state.sel && !count(),'Enter only locates');
          preview('b');
          expect(state.sel==='c' && by('source-current').disabled && scene('b').classList.contains('in-board'),'existing preview');
          card('b');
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
          const locate = () => by('source-q').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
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
          search('map320'); locate();
          await wait(()=>document.querySelector('.node[data-id="map320"]'));
          card('map320'); await wait(selectedCard);
          const camera = JSON.stringify(state.view);
          click('fit');
          for(let i=0;i<20 && state.view.k>=.2;i++)
            by('graphwrap').dispatchEvent(new WheelEvent('wheel',{deltaY:100,clientX:720,clientY:430}));
          await frame(); await frame();
          expect(!selectedCard() && !by('graph-edges').hidden,'zoom out to overview');
          locate(); await wait(selectedCard);
          expect(JSON.stringify(state.view)===camera,'locate card and restore check mark');
          selectedCard().querySelector('.source-play').dispatchEvent(new MouseEvent('click',{bubbles:true}));
          expect(!state.booted && by('play').textContent==='停止' && !by('play').disabled,'allow stop during boot');
          click('play');
          const win = by('player').contentWindow;
          await wait(()=>win.requests?.length===1);
          expect(!win.requests[0].auto && by('play').textContent==='播放','respect stop after boot');
          search(''); escape();
          expect(!state.sel && state.picking && by('source-count').textContent==='2','escape closes just the preview');
          click('source-confirm');
          expect(state.custom.nodes.join()===picked+',map320' && !state.edges.length,'commit from multiple pages');
          click('board-add'); escape();
          expect(!state.picking && state.custom.nodes.length===2,'escape returns to custom graph');
          await wait(()=>by('board-save').textContent==='已保存');
        """)

    def test_arrows_start_at_destination_and_sort_upwards(self):
        self.run_page(r"""
          const frame = () => new Promise(resolve=>requestAnimationFrame(resolve));
          const list = by('queue-items'), rows = list.children;
          const route = i => document.querySelector('.route-arrow[data-order="'+i+'"]');
          const label = i => document.querySelector('.route-label[data-order="'+i+'"]');
          const current = () => Number(list.querySelector('.current')?.dataset.index);
          const hit = target => target.dispatchEvent(new MouseEvent('click',{bubbles:true}));
          click('board-create'); click('board-confirm'); click('board-add'); click('source-all'); click('source-confirm');
          click('queue-add'); card('a'); click('queue-done');
          expect(route(0)?.dataset.to==='a' && !label(0).querySelector('text'),'single item has an unnumbered entry');
          await frame(); await frame();
          const path = route(0).querySelector('.route-line');
          const end = path.getPointAtLength(path.getTotalLength());
          const pivot = end.matrixTransform(path.getScreenCTM());
          for(let i=0;i<20 && state.view.k<2.5;i++)
            by('graphwrap').dispatchEvent(new WheelEvent('wheel',{deltaY:-1,clientX:pivot.x,clientY:pivot.y}));
          await frame(); await frame();
          const tip = new DOMPoint(end.x+4, end.y+10).matrixTransform(path.getScreenCTM());
          const target = document.elementFromPoint(tip.x,tip.y);
          expect(target?.closest('.route-arrow')===route(0),'zoomed arrowhead is clickable up to its edge');
          hit(target);
          const win = by('player').contentWindow;
          await wait(()=>win.requests?.length===1);
          expect(current()===0 && win.requests[0].id==='a','play from first arrow');
          click('pause'); click('play');
          expect(by('queue-pause').disabled && !state.sel && by('queue-play').textContent==='播放','stop while paused');
          click('fit');
          click('queue-add'); card('b'); card('a'); card('c'); click('queue-done');
          expect(state.custom.playlist.join()==='a,b,a,c','duplicate positions');
          hit(label(2).querySelector('text'));
          expect(current()===2 && win.requests.at(-1).id==='a' && win.requests.at(-1).options.nextId==='c','target the second a');
          expect(route(2).classList.contains('current') && !route(0).classList.contains('current'),'highlight incoming edge');
          const old = win.requests.at(-1);
          hit(route(1).querySelector('.route-line'));
          expect(current()===1 && state.sel==='b','click path, not its source');
          win.emit('end',old); await frame();
          expect(current()===1,'ignore a late event from the previous arrow');
          win.emit('end'); await wait(()=>current()===2);
          expect(state.sel==='a','continue from clicked occurrence');
          label(3).dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
          expect(current()===3 && state.sel==='c','keyboard arrow');
          click('queue-pause'); click('queue-play');
          expect(!state.sel && by('queue-pause').disabled && by('queue-play').textContent==='播放','stop from list');

          const drag = (from, onto, above) => {
            const dataTransfer=new DataTransfer();
            rows[from].dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer}));
            const r=rows[onto].getBoundingClientRect();
            rows[onto].dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer,clientY:above?r.top+2:r.bottom-2}));
          };
          drag(0,3,true);
          expect(state.custom.playlist.join()==='b,a,c,a' && route(0).dataset.to==='b','drop above last, replace entry');
          drag(3,0,false);
          expect(state.custom.playlist.join()==='a,b,a,c','drop below first');
          rows[0].querySelector('.up').click();
          expect(state.custom.playlist.join()==='b,a,a,c','up moves later');
          hit(route(2));
          expect(current()===2 && state.sel==='a','self edge targets second occurrence');
          rows[2].querySelector('.down').click();
          expect(current()===1 && label(1).classList.contains('current'),'same occurrence follows reorder');
          click('queue-play'); click('queue-add');
          for(let i=0;i<20;++i) card('b');
          click('queue-done'); await frame();
          expect(list.scrollTop<0 && list.lastChild.getBoundingClientRect().top>=list.getBoundingClientRect().top-1,'append scrolls up');
          click('queue-play'); await frame();
          expect(current()===0 && Math.abs(list.scrollTop)<8,'start scrolls to bottom');
          click('queue-play'); await wait(()=>by('board-save').textContent==='已保存');
        """)

    def test_large_board_canvas_routes(self):
        nodes = server.State.graph['nodes']
        extra = ['n%d' % i for i in range(2000)]
        nodes.extend({'id': key, 'title': key, 'kind': 'talk', 'source': {'map': 2, 'event': i+1},
                      'pos': {'x': i, 'depth': 0}, 'lines': [{'t': [key]}]} for i, key in enumerate(extra))
        positions = {'a': [0, 0], 'b': [270, 0], 'c': [270, -158]}
        positions.update({key: [(i % 50 + 3) * 270, -(i // 50) * 158] for i, key in enumerate(extra)})
        self.assertTrue(custom_graphs.save(self.root / '.stage', {n['id']: n for n in nodes}, {
            'time': 1, 'graphs': [{'id': 'many', 'name': 'Many scenes', 'nodes': list(positions),
                                    'positions': positions, 'playlist': ['a', 'b', 'c', 'a']}]}))
        self.run_page(r"""
          const frame = () => new Promise(resolve=>requestAnimationFrame(resolve));
          const wrap = by('graphwrap');
          change('many');
          by('q').value='a'; by('q').dispatchEvent(new Event('input'));
          by('q').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
          await wait(()=>state.sel==='a'); await frame(); await frame();
          const view = wrap.getBoundingClientRect();
          const cx=view.left+view.width/2, cy=view.top+view.height/2;
          for(let i=0;i<50 && state.view.k<1;i++)
            wrap.dispatchEvent(new WheelEvent('wheel',{deltaY:-1,clientX:cx,clientY:cy}));
          await frame(); await frame();
          expect(!document.querySelector('.route-arrow') && !by('graph-edges').hidden,'canvas paths');
          const clickArrow = (dx, dy) => {
            const a=document.querySelector('.node[data-id="a"] rect').getBoundingClientRect();
            const x=a.left+a.width/2+dx*state.view.k, y=a.top+a.height/2+dy*state.view.k;
            const target=document.elementFromPoint(x,y);
            expect(wrap.contains(target) && !target.closest('.node'),'exposed canvas arrow');
            for(const type of ['mousedown','mouseup','click']) target.dispatchEvent(new MouseEvent(type,
              {bubbles:true,clientX:x,clientY:y,buttons:type==='mousedown'?1:0}));
          };
          clickArrow(0,88);
          expect(by('queue-items').children[0].classList.contains('current'),'canvas entry');
          clickArrow(135,0);
          expect(state.sel==='b' && by('queue-items').children[1].classList.contains('current'),'canvas label');
          clickArrow(0,63);
          expect(state.sel==='a' && by('queue-items').children[0].classList.contains('current'),'canvas line');
          click('queue-play');
        """)
