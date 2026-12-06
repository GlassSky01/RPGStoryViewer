"""导出：目录页 + 回放器 + Markdown + JSON + 报告。

输出目录结构：
    out/
      index.html            目录 + 回放器（单文件，双击即开）
      data/fragments.js     全部片段数据（<script src> 引入，file:// 下也能用）
      assets/pictures/      用到的 CG（去重，只拷一份）
      fragments/001_xxx/
          scene.md          带插图位置的阅读版
          scene.json        机器可读版
      manifest.json         索引
      report.md             校验报告
"""

from __future__ import annotations

import html
import json
import re
import shutil
from pathlib import Path

from .model import GameData, Segment
from .extract import Result

_BAD_NAME = re.compile(r'[\\/:*?"<>|\r\n\t]')


# --------------------------------------------------------------------------- 公共


def export(res: Result, out_dir: str | Path) -> Path:
    out = Path(out_dir).resolve()
    out.mkdir(parents=True, exist_ok=True)

    frag_root = out / "fragments"
    asset_dir = out / "assets" / "pictures"
    data_dir = out / "data"
    for d in (frag_root, asset_dir, data_dir):
        d.mkdir(parents=True, exist_ok=True)

    copy = _PictureCopier(res.game, asset_dir)
    for seg in res.segments:
        for name in seg.cgs:
            copy.ensure(name)

    payload = _payload(res, copy.map)
    (data_dir / "fragments.js").write_text(
        "window.RPGCG = " + json.dumps(payload, ensure_ascii=False) + ";\n",
        encoding="utf-8",
    )

    for seg in res.segments:
        _write_fragment(seg, frag_root, copy.map)

    (out / "index.html").write_text(_html(payload), encoding="utf-8")
    (out / "manifest.json").write_text(
        json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    from .extract import report

    (out / "report.md").write_text(report(res), encoding="utf-8")
    copy.write_report(out / "report.md")

    return out


# --------------------------------------------------------------------------- 资源


class _PictureCopier:
    """把用到的 CG 拷进输出目录，并记录缺失 / 孤儿。"""

    def __init__(self, game: GameData, dest: Path):
        self.game = game
        self.dest = dest
        self.map: dict[str, str] = {}  # 逻辑名 -> 输出文件名
        self.missing: list[str] = []

    def ensure(self, name: str) -> str:
        if name in self.map:
            return self.map[name]
        src = self.game.find_image(name, "pictures")
        if src is None:
            self.missing.append(name)
            self.map[name] = ""
            return ""
        target = self.dest / _safe_file(src.name)
        if not target.exists():
            shutil.copy2(src, target)
        self.map[name] = f"assets/pictures/{target.name}"
        return self.map[name]

    def write_report(self, path: Path) -> None:
        if not self.missing:
            return
        with path.open("a", encoding="utf-8") as f:
            f.write("\n## 图片缺失明细\n\n")
            for name in sorted(set(self.missing)):
                f.write(f"- `{name}`\n")


def _safe_file(name: str) -> str:
    return _BAD_NAME.sub("_", name)


def _safe_dir(text: str, limit: int = 40) -> str:
    t = _BAD_NAME.sub("_", text).strip(" .")
    t = re.sub(r"\s+", " ", t)
    return t[:limit].strip() or "untitled"


# --------------------------------------------------------------------------- 数据


def _payload(res: Result, imgmap: dict[str, str]) -> dict:
    game = res.game
    segs = []
    for s in res.segments:
        segs.append(
            {
                "index": s.index,
                "title": s.title,
                "kind": s.kind,
                "dir": _dir_name(s),
                "cgs": list(s.cgs),
                "imgs": {n: imgmap.get(n, "") for n in s.cgs},
                "comments": list(s.comments),
                "sources": _dedupe_sources(s.sources),
                "lines": [
                    {
                        "t": [x for x in ln.text],
                        "c": [x for x in ln.comments],
                        "b": [x for x in ln.branch],
                        "p": [dict(p.to_dict(), a=imgmap.get(p.name, "")) for p in ln.pics],
                        "balloon": [x for x in ln.balloon],
                        "se": [x for x in ln.se],
                        "choice": ln.followed_by_choice,
                    }
                    for ln in s.lines
                ],
            }
        )
    return {
        "game": {
            "title": game.title,
            "engine": game.engine,
            "version": game.version,
        },
        "screen": {"w": game.screen_width, "h": game.screen_height},
        "segments": segs,
    }


def _dir_name(seg: Segment) -> str:
    return f"{seg.index:03d}_{_safe_dir(seg.title)}"


def _dedupe_sources(sources: list[dict]) -> list[dict]:
    out = []
    for s in sources:
        key = (s.get("map"), s.get("event"), s.get("page"), tuple(s.get("ce") or []))
        if any(
            (o.get("map"), o.get("event"), o.get("page"), tuple(o.get("ce") or [])) == key
            for o in out
        ):
            continue
        out.append(s)
    return out


# --------------------------------------------------------------------------- 单段文件


def _write_fragment(seg: Segment, frag_root: Path, imgmap: dict[str, str]) -> None:
    d = frag_root / _dir_name(seg)
    d.mkdir(parents=True, exist_ok=True)
    (d / "scene.json").write_text(
        json.dumps(seg.to_dict(), ensure_ascii=False, indent=2), encoding="utf-8"
    )
    (d / "scene.md").write_text(_markdown(seg, imgmap), encoding="utf-8")


def _markdown(seg: Segment, imgmap: dict[str, str]) -> str:
    L: list[str] = []
    L.append(f"# {seg.index}. {seg.title}")
    L.append("")
    src = seg.sources[0] if seg.sources else {}
    if src.get("map"):
        where = f"Map{src['map']:02d} {src.get('mapName') or ''} / 事件{src.get('event')} / 第{int(src.get('page') or 0) + 1}页"
    else:
        where = f"公共事件 {src.get('eventName') or ''}"
    if len(seg.sources) > 1:
        where += f"（共 {len(seg.sources)} 处触发）"
    L.append(f"- 来源：{where}")
    L.append(f"- 图片：{'、'.join(f'`{c}`' for c in seg.cgs) or '（无）'}")
    L.append(f"- 行数：{seg.line_count}｜类型：{'换装/预览' if seg.kind == 'preview' else '剧情'}")
    if seg.comments:
        L.append("")
        L.append("**舞台说明**")
        L.append("")
        for c in seg.comments:
            L.append(f"> {c}")
    L.append("")
    L.append("---")
    L.append("")

    shown: tuple[str, ...] = ()
    for ln in seg.lines:
        sig = ln.sig
        if sig != shown:
            shown = sig
            for p in ln.pics:
                asset = imgmap.get(p.name, "")
                if asset:
                    L.append(f"![{p.name}](../../{asset})")
                    L.append("")
        if ln.branch:
            L.append(f"*（{' › '.join(ln.branch)}）*")
            L.append("")
        for c in ln.comments:
            L.append(f"> {c}")
            L.append("")
        text = "".join(ln.text).strip()
        if not text:
            continue
        L.append(text)
        L.append("")
    return "\n".join(L)


def _img_file_name(name: str) -> str:
    return name


# --------------------------------------------------------------------------- HTML


def _html(payload: dict) -> str:
    data = json.dumps(payload, ensure_ascii=False)
    return TEMPLATE.replace("__DATA__", data)


TEMPLATE = r"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>剧情片段 · 回放</title>
<style>
  :root{
    --bg:#14161a; --panel:#1c1f26; --panel2:#232733; --line:#2f3542;
    --fg:#e8eaf0; --dim:#9aa3b5; --accent:#6ea8fe; --accent2:#ffb86b;
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--fg);
       font-family:"Microsoft YaHei UI","Microsoft YaHei",system-ui,sans-serif;}
  header{position:sticky;top:0;z-index:20;background:rgba(20,22,26,.94);
         backdrop-filter:blur(8px);border-bottom:1px solid var(--line);
         padding:10px 16px;display:flex;gap:14px;align-items:center;flex-wrap:wrap}
  header h1{font-size:15px;margin:0;font-weight:600;letter-spacing:.3px}
  header .meta{font-size:12px;color:var(--dim)}
  .tabs{display:flex;gap:6px;margin-left:auto}
  .tabs button{background:var(--panel);color:var(--dim);border:1px solid var(--line);
    border-radius:8px;padding:5px 12px;font-size:12px;cursor:pointer}
  .tabs button.on{color:#fff;border-color:var(--accent);background:#20304a}
  .search{background:var(--panel);border:1px solid var(--line);border-radius:8px;
    color:var(--fg);padding:6px 10px;font-size:12px;width:200px;outline:none}
  .search:focus{border-color:var(--accent)}

  #view{max-width:1180px;margin:0 auto;padding:18px 16px 60px}
  #grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:14px}
  .card{background:var(--panel);border:1px solid var(--line);border-radius:12px;
        overflow:hidden;cursor:pointer;transition:.15s;display:flex;flex-direction:column}
  .card:hover{transform:translateY(-2px);border-color:var(--accent)}
  .thumb{aspect-ratio:816/624;background:#000 center/cover no-repeat;position:relative}
  .thumb .idx{position:absolute;top:6px;left:6px;background:rgba(0,0,0,.62);
      color:#fff;font-size:11px;padding:2px 7px;border-radius:999px}
  .thumb .kindp{position:absolute;top:6px;right:6px;background:rgba(255,184,107,.9);
      color:#20160a;font-size:10px;padding:2px 6px;border-radius:999px}
  .card .body{padding:9px 11px 11px}
  .card .t{font-size:13px;line-height:1.35;margin-bottom:5px;
      display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
  .card .s{font-size:11px;color:var(--dim);display:flex;justify-content:space-between}

  #reader{display:none}
  .bar{display:flex;gap:10px;align-items:center;margin-bottom:12px;flex-wrap:wrap}
  .bar .title{font-size:16px;font-weight:600}
  .bar .sub{font-size:12px;color:var(--dim)}
  .bar button{background:var(--panel2);color:var(--fg);border:1px solid var(--line);
    border-radius:8px;padding:6px 12px;font-size:12px;cursor:pointer}
  .bar button:hover{border-color:var(--accent)}
  .bar button:disabled{opacity:.35;cursor:default}
  .spacer{flex:1}

  .stagewrap{background:#000;border-radius:12px;overflow:hidden;border:1px solid var(--line);
     position:relative}
  .stage{position:relative;margin:0 auto;background:#0a0a0c;overflow:hidden}
  .stage img{position:absolute;image-rendering:auto;user-select:none;pointer-events:none}
  .stage .hint{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;
     color:#5a6172;font-size:13px}

  .textbox{margin-top:12px;background:linear-gradient(180deg,#1f2430,#171b24);
    border:1px solid var(--line);border-radius:12px;padding:14px 18px;min-height:118px;
    position:relative}
  .textbox .speaker{font-size:12px;color:var(--accent2);margin-bottom:6px}
  .textbox .line{font-size:15px;line-height:1.75;white-space:pre-wrap}
  .textbox .stage-note{font-size:12px;color:var(--dim);font-style:italic;margin-bottom:6px}
  .textbox .branch{font-size:11px;color:#7d879c99;margin-bottom:6px}
  .nav{display:flex;gap:8px;align-items:center;margin-top:10px}
  .progress{flex:1;height:3px;background:#2a303c;border-radius:9px;overflow:hidden}
  .progress i{display:block;height:100%;background:var(--accent);width:0}
  .hintkeys{font-size:11px;color:#5f6879}
  .side{display:grid;grid-template-columns:1fr;gap:14px}
  @media(min-width:1080px){.readerbody{display:grid;grid-template-columns:1fr 260px;gap:16px;align-items:start}}
  .toollist{background:var(--panel);border:1px solid var(--line);border-radius:12px;overflow:hidden}
  .toollist .h{font-size:12px;color:var(--dim);padding:8px 12px;border-bottom:1px solid var(--line)}
  .toollist .it{display:flex;gap:8px;padding:7px 12px;font-size:12px;cursor:pointer;border-bottom:1px solid #242936}
  .toollist .it:hover{background:#20242e}
  .toollist .it.on{background:#20304a}
  .toollist .it .n{color:var(--dim);min-width:26px}
  .toollist{max-height:70vh;overflow:auto}
</style>
</head>
<body>
<header>
  <h1>剧情片段回放</h1>
  <span class="meta" id="meta"></span>
  <div class="tabs">
    <input class="search" id="search" placeholder="搜索标题 / 台词…">
    <button id="tab-all" class="on">全部</button>
    <button id="tab-scene">剧情</button>
    <button id="tab-preview">换装/预览</button>
  </div>
</header>

<div id="view">
  <div id="grid"></div>

  <div id="reader">
    <div class="bar">
      <button id="back">← 返回目录</button>
      <div>
        <div class="title" id="rtitle"></div>
        <div class="sub" id="rsub"></div>
      </div>
      <div class="spacer"></div>
      <button id="prev">上一句</button>
      <button id="next">下一句</button>
      <button id="auto">自动播放</button>
    </div>
    <div class="readerbody">
      <div>
        <div class="stagewrap"><div class="stage" id="stage"><div class="hint">（这一句没有图片）</div></div></div>
        <div class="textbox">
          <div class="branch" id="rbranch"></div>
          <div class="stage-note" id="rnote"></div>
          <div class="line" id="rtext"></div>
        </div>
        <div class="nav">
          <div class="progress"><i id="rprog"></i></div>
          <span class="hintkeys">空格/→ 下一句 · ← 上一句 · Esc 返回</span>
        </div>
      </div>
      <div class="toollist"><div class="h">本段台词（点击跳转）</div><div id="linelist"></div></div>
    </div>
  </div>
</div>

<script src="data/fragments.js"></script>
<script>
(function(){
const DATA = window.RPGCG;
const SW = DATA.screen.w, SH = DATA.screen.h;
const $ = s => document.querySelector(s);
$('#meta').textContent = (DATA.game.title||'未命名') + ' · ' + DATA.segments.length + ' 个片段';

let filter = 'all';
let query = '';
let curSeg = null, curLine = 0, autoTimer = null;

/* ---------- 目录 ---------- */
function assetOf(seg){
  if(!seg.cgs.length) return '';
  return seg.imgs[seg.cgs[0]] || '';
}

function renderGrid(){
  const grid = $('#grid');
  grid.innerHTML = '';
  let list = DATA.segments.filter(s=>{
    if(filter==='scene' && s.kind!=='scene') return false;
    if(filter==='preview' && s.kind!=='preview') return false;
    if(query){
      const hay = (s.title + ' ' + s.lines.map(l=>l.t.join('')).join(' '));
      if(hay.toLowerCase().indexOf(query.toLowerCase())<0) return false;
    }
    return true;
  });
  for(const seg of list){
    const el = document.createElement('div');
    el.className='card';
    const a = assetOf(seg);
    const bg = a ? `background-image:url('${a.split('/').map(encodeURIComponent).join('/')}')` : '';
    el.innerHTML = `<div class="thumb" style="${bg}">
        <div class="idx">${seg.index}</div>
        ${seg.kind==='preview'?'<div class="kindp">预览</div>':''}
      </div>
      <div class="body">
        <div class="t">${esc(seg.title)}</div>
        <div class="s"><span>${esc((seg.sources[0]&&seg.sources[0].mapName)||'公共事件')} · ${seg.lines.length} 行</span><span>${esc(seg.cgs[0]||'')}</span></div>
      </div>`;
    el.onclick = ()=>openSegment(seg);
    grid.appendChild(el);
  }
  if(!list.length){ grid.innerHTML = '<div style="color:#9aa3b5;font-size:13px">没有匹配的片段</div>'; }
}

function esc(s){ return String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }

/* ---------- 回放 ---------- */
function openSegment(seg){
  curSeg = seg; curLine = 0;
  $('#view').querySelector('#grid').style.display='none';
  $('#reader').style.display='block';
  $('#rtitle').textContent = seg.index + '. ' + seg.title;
  const src = seg.sources[0]||{};
  $('#rsub').textContent = (src.mapName? src.mapName+' · 事件'+src.event+' · 第'+(src.page+1)+'页' : '公共事件 '+(src.eventName||'')) +
      (seg.sources.length>1? ' · 共'+seg.sources.length+'处触发':'') + ' · ' + seg.lines.length + ' 句';
  buildLineList(seg);
  fitStage();
  showLine(0);
  history.replaceState(null, '', '#seg=' + seg.index);
  window.scrollTo({top:0});
}

function fitStage(){
  const stage = $('#stage');
  const maxW = Math.min(document.querySelector('#view').clientWidth || SW, SW*1.0);
  const scale = Math.max(0.3, Math.min(1, maxW / SW));
  stage.style.width = (SW*scale)+'px';
  stage.style.height = (SH*scale)+'px';
  stage.dataset.scale = scale;
}

function showLine(i){
  const seg = curSeg; if(!seg) return;
  i = Math.max(0, Math.min(seg.lines.length-1, i));
  curLine = i;
  const ln = seg.lines[i];
  const stage = $('#stage');
  stage.innerHTML = '';
  const scale = parseFloat(stage.dataset.scale || 1);

  if(!ln.p.length){
    const h = document.createElement('div');
    h.className='hint'; h.textContent='（这一句没有图片）';
    stage.appendChild(h);
  }
  for(const p of ln.p){
    const img = document.createElement('img');
    img.src = p.a || '';
    // MV 语义：x,y 是「锚点」位置。origin=0 锚左上角，origin=1 锚中心。
    // 用 translate(-50%,-50%) 把中心挪到 (x,y)，再绕中心缩放（负 scale = 水平镜像）。
    img.style.left = (p.x*scale)+'px';
    img.style.top  = (p.y*scale)+'px';
    const kx = (p.sx/100)*scale, ky = (p.sy/100)*scale;
    if(p.origin===1){
      img.style.transformOrigin = 'center center';
      img.style.transform = `translate(-50%,-50%) scale(${kx},${ky})`;
    }else{
      img.style.transformOrigin = 'top left';
      img.style.transform = `scale(${kx},${ky})`;
    }
    img.style.opacity = (p.opacity/255);
    stage.appendChild(img);
  }

  $('#rbranch').textContent = (ln.b||[]).length ? '（'+(ln.b).join(' › ')+'）' : '';
  $('#rnote').textContent = (ln.c||[]).join('\n');
  $('#rtext').textContent = (ln.t||[]).join('\n') || '（旁白）';
  document.getElementById('rprog').style.width = ((i+1)/seg.lines.length*100)+'%';

  document.querySelectorAll('#linelist .it').forEach(el=>{
    el.classList.toggle('on', +el.dataset.i === i);
  });
  const active = document.querySelector('#linelist .it.on');
  if(active) active.scrollIntoView({block:'nearest'});
}

function buildLineList(seg){
  const box = $('#linelist');
  box.innerHTML = '';
  seg.lines.forEach((ln,i)=>{
    const el = document.createElement('div');
    el.className='it'; el.dataset.i = i;
    const txt = (ln.t||[]).join(' ').slice(0,26) || '（旁白）';
    el.innerHTML = `<span class="n">${i+1}</span><span>${esc(txt)}</span>`;
    el.onclick = ()=>{ showLine(i); };
    box.appendChild(el);
  });
}

function closeReader(){
  stopAuto();
  $('#reader').style.display='none';
  $('#view').querySelector('#grid').style.display='grid';
  curSeg=null;
  history.replaceState(null, '', '#');
}

function stopAuto(){ if(autoTimer){clearInterval(autoTimer); autoTimer=null; $('#auto').textContent='自动播放';} }
function toggleAuto(){
  if(autoTimer){ stopAuto(); return; }
  $('#auto').textContent='停止';
  autoTimer = setInterval(()=>{
    if(!curSeg) return stopAuto();
    if(curLine >= curSeg.lines.length-1){ stopAuto(); return; }
    showLine(curLine+1);
  }, 2600);
}

/* ---------- 事件 ---------- */
$('#back').onclick = closeReader;
$('#prev').onclick = ()=>showLine(curLine-1);
$('#next').onclick = ()=>showLine(curLine+1);
$('#auto').onclick = toggleAuto;
$('#search').oninput = e=>{ query = e.target.value.trim(); renderGrid(); };
$('#tab-all').onclick = ()=>{ filter='all'; setTab(); };
$('#tab-scene').onclick = ()=>{ filter='scene'; setTab(); };
$('#tab-preview').onclick = ()=>{ filter='preview'; setTab(); };
function setTab(){
  ['all','scene','preview'].forEach(k=>{
    $('#tab-'+k).classList.toggle('on', filter===k);
  });
  renderGrid();
}
document.addEventListener('keydown', e=>{
  if(!curSeg) return;
  if(e.key===' '||e.key==='ArrowRight'){ e.preventDefault(); showLine(curLine+1); }
  else if(e.key==='ArrowLeft'){ e.preventDefault(); showLine(curLine-1); }
  else if(e.key==='Escape'){ closeReader(); }
});
window.addEventListener('resize', ()=>{ if(curSeg){ fitStage(); showLine(curLine); } });

renderGrid();

/* 深链：#seg=16 直接打开第 16 段 */
(function(){
  const m = /seg=(\d+)/.exec(location.hash||'');
  if(m){
    const seg = DATA.segments.find(s=>String(s.index)===m[1]);
    if(seg) openSegment(seg);
  }
})();
})();
</script>
</body>
</html>
"""
