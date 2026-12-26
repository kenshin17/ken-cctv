// Ken CCTV dashboard. go2rtc's player (video-rtc.js) is proxied by nginx at /video-rtc.js,
// and the API at /api, so everything is same-origin.
import { VideoRTC } from '/video-rtc.js';

const NO_SIGNAL_MS = 20000;

const STATE_TEXT = {
  connecting: 'Đang kết nối',
  live: 'Trực tiếp',
  error: 'Lỗi',
  off: 'Chưa cấu hình',
};

/**
 * Thin wrapper around go2rtc's VideoRTC: no native controls, muted autoplay,
 * and a `state` event so the tile can show live / connecting / error.
 */
class VideoPlayer extends VideoRTC {
  oninit() {
    super.oninit();
    this.video.controls = false;
    this.video.muted = true;
    this.video.addEventListener('playing', () => this.setState('live'));
    this.video.addEventListener('resize', () => this.emit());
    this.watch();
  }

  onopen() {
    const modes = super.onopen();
    this.onmessage.player = (msg) => {
      if (msg.type === 'error') this.setState('error', msg.value);
      else if (['mse', 'hls', 'mp4', 'mjpeg'].includes(msg.type)) this.transport = msg.type;
    };
    return modes;
  }

  onpcvideo(video2) {
    super.onpcvideo(video2);
    if (this.pcState === WebSocket.OPEN) this.transport = 'webrtc';
    this.emit();
  }

  onclose() {
    const reconnecting = super.onclose();
    if (reconnecting && this.state === 'live') this.setState('connecting');
    return reconnecting;
  }

  // Flag "no signal" if nothing plays within NO_SIGNAL_MS of (re)connecting.
  watch() {
    clearTimeout(this.watchTID);
    this.watchTID = setTimeout(() => {
      if (this.state !== 'live' && this.isConnected) {
        this.setState('error', this.lastError || 'Không có tín hiệu');
      }
    }, NO_SIGNAL_MS);
  }

  setState(state, detail = '') {
    if (state === 'error') this.lastError = detail;
    if (state === 'connecting') this.watch();
    this.state = state;
    this.detail = detail;
    this.emit();
  }

  emit() {
    this.dispatchEvent(new CustomEvent('state', { detail: {
      state: this.state || 'connecting',
      detail: this.detail || '',
      transport: this.transport || '',
      width: this.video?.videoWidth || 0,
      height: this.video?.videoHeight || 0,
    } }));
  }

  disconnectedCallback() {
    clearTimeout(this.watchTID);
    super.disconnectedCallback();
  }
}
customElements.define('video-player', VideoPlayer);

function createPlayer(stream) {
  const player = document.createElement('video-player');
  player.src = new URL(`/api/ws?src=${encodeURIComponent(stream)}`, location.href);
  return player;
}

// ---------- grid ----------
const grid = document.getElementById('grid');
const tpl = document.getElementById('tile-tpl');
const summary = document.getElementById('summary');
const tileStates = new Map();

function updateSummary() {
  const configured = [...tileStates.values()].filter((s) => s !== 'off');
  const live = configured.filter((s) => s === 'live').length;
  summary.textContent = configured.length
    ? `${live}/${configured.length} camera đang trực tiếp`
    : 'Chưa có camera nào được cấu hình';
}

function renderTile(cam, configured) {
  const tile = tpl.content.firstElementChild.cloneNode(true);
  tile.dataset.id = cam.id;
  tile.dataset.stream = cam.stream;
  tile.querySelector('.tile-name').textContent = cam.name;
  tile.querySelector('.tile-loc').textContent = cam.location || '';
  tile.setAttribute('aria-label', `${cam.name}${cam.location ? ', ' + cam.location : ''}`);

  const badgeText = tile.querySelector('.badge-text');
  const mode = tile.querySelector('.mode');
  const res = tile.querySelector('.tile-res');
  const msg = tile.querySelector('.tile-msg');

  const setTile = ({ state, detail, transport, width, height }) => {
    tile.dataset.state = state;
    badgeText.textContent = STATE_TEXT[state] || state;
    msg.textContent = state === 'error' ? detail || '' : '';
    mode.textContent = state === 'live' ? transport : '';
    res.textContent = state === 'live' && width ? `${width}×${height}` : '';
    tileStates.set(cam.id, state);
    updateSummary();
  };

  if (!configured) {
    tile.classList.add('is-empty');
    tile.removeAttribute('tabindex');
    const empty = tile.querySelector('.tile-empty');
    empty.hidden = false;
    empty.querySelector('.tile-empty-title').textContent = `${cam.name} chưa được thêm`;
    empty.querySelector('.tile-empty-hint').innerHTML =
      `Thêm stream <code>${cam.stream}</code> vào <code>go2rtc/go2rtc.yaml</code> rồi khởi động lại.`;
    tile.querySelector('.tile-overlay').style.display = 'none';
    setTile({ state: 'off' });
    grid.appendChild(tile);
    return;
  }

  const player = createPlayer(cam.sub || cam.stream);
  player.addEventListener('state', (e) => setTile(e.detail));
  tile.querySelector('.tile-media').appendChild(player);
  setTile({ state: 'connecting' });

  const open = () => openViewer(cam);
  tile.addEventListener('click', open);
  tile.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
  });

  grid.appendChild(tile);
}

// ---------- fit all tiles in one screen ----------
const ASPECT = 16 / 9;

// Try every column count and keep the one whose 16:9 tiles are largest while
// every row still fits in the grid's height.
function layoutGrid() {
  const n = grid.querySelectorAll('.tile').length;
  if (!n) return;
  const cs = getComputedStyle(grid);
  const gap = parseFloat(cs.columnGap) || 0;
  const w = grid.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const h = grid.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  if (w <= 0 || h <= 0) return;

  let best = 0;
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const byWidth = (w - gap * (cols - 1)) / cols;
    const byHeight = ((h - gap * (rows - 1)) / rows) * ASPECT;
    best = Math.max(best, Math.min(byWidth, byHeight));
  }
  // floor (minus a hair) so rounding never pushes a tile onto an extra row
  grid.style.setProperty('--tile-w', `${Math.max(0, Math.floor(best) - 1)}px`);
}

new ResizeObserver(layoutGrid).observe(grid);

// ---------- full-screen viewer ----------
const viewer = document.getElementById('viewer');
const viewerBody = document.getElementById('viewer-body');
const viewerTitle = document.getElementById('viewer-title');
const audioBtn = document.getElementById('viewer-audio');
let viewerCam = null;
let viewerPlayer = null;

function openViewer(cam) {
  viewerCam = cam;
  viewerTitle.textContent = `${cam.name}${cam.location ? ' · ' + cam.location : ''}`;
  viewerPlayer = createPlayer(cam.stream);
  viewerPlayer.background = true; // keep streaming even if the dialog loses visibility briefly
  viewerBody.replaceChildren(viewerPlayer);
  audioBtn.textContent = 'Bật tiếng';
  viewer.showModal();
  setupPtz(cam);
}

function closeViewer() {
  resetPtz();
  if (viewerPlayer) {
    viewerPlayer.ondisconnect();
    viewerPlayer = null;
  }
  viewerBody.replaceChildren();
  viewerCam = null;
}

viewer.addEventListener('close', closeViewer);
document.getElementById('viewer-close').addEventListener('click', () => viewer.close());

audioBtn.addEventListener('click', () => {
  const video = viewerPlayer?.video;
  if (!video) return;
  video.muted = !video.muted;
  if (!video.muted) video.play().catch(() => {});
  audioBtn.textContent = video.muted ? 'Bật tiếng' : 'Tắt tiếng';
});

document.getElementById('viewer-snap').addEventListener('click', () => {
  if (!viewerCam) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const a = document.createElement('a');
  a.href = `/api/frame.jpeg?src=${encodeURIComponent(viewerCam.stream)}`;
  a.download = `${viewerCam.id}_${stamp}.jpg`;
  a.click();
});

// ---------- pan/tilt (ptz service behind /api/ptz/) ----------
// Hold a pad button or an arrow key to turn. Each move lasts about a second on the server, so
// it is resent while held: a lost "stop" (closed tab, dropped Wi-Fi) never leaves it turning.
const PTZ_SPEED = 0.5;
const PTZ_REPEAT_MS = 400;
const PTZ_DIRS = { up: [0, 1], down: [0, -1], left: [-1, 0], right: [1, 0] };
const PTZ_KEYS = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
const ptzPad = document.getElementById('ptz');
const ptzPreset = document.getElementById('ptz-preset');
let ptzCam = null; // camera id while the open viewer's camera has PTZ
let ptzDir = null;
let ptzTimer = null;

const ptzSession = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
let ptzSeq = 0;
const moving = new Set();

async function ptzPost(action, body = {}) {
  if (!ptzCam) return;
  const cam = ptzCam;
  const move = action === 'move';
  if (move && moving.has(cam)) return;
  if (move) moving.add(cam);
  try {
    const res = await fetch(`/api/ptz/${encodeURIComponent(cam)}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, session: ptzSession, seq: ++ptzSeq }),
      keepalive: action === 'stop',
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    console.warn('PTZ', cam, action, err);
  } finally {
    if (move) moving.delete(cam);
  }
}

function ptzStart(dir) {
  if (!ptzCam || ptzDir === dir) return;
  clearInterval(ptzTimer);
  ptzDir = dir;
  const [x, y] = PTZ_DIRS[dir];
  const send = () => ptzPost('move', { x: x * PTZ_SPEED, y: y * PTZ_SPEED });
  send();
  ptzTimer = setInterval(send, PTZ_REPEAT_MS);
  for (const b of ptzPad.querySelectorAll('[data-dir]')) b.classList.toggle('is-active', b.dataset.dir === dir);
}

function ptzStop() {
  if (!ptzDir) return;
  clearInterval(ptzTimer);
  ptzTimer = null;
  ptzDir = null;
  ptzPost('stop');
  for (const b of ptzPad.querySelectorAll('.is-active')) b.classList.remove('is-active');
}

function resetPtz() {
  ptzStop();
  ptzCam = null;
  ptzPad.hidden = true;
  ptzPreset.hidden = true;
}

async function setupPtz(cam) {
  resetPtz();
  let info;
  try {
    const res = await fetch(`/api/ptz/${encodeURIComponent(cam.id)}`, { cache: 'no-store' });
    if (!res.ok) return; // 404: no PTZ for this camera; 502: camera unreachable
    info = await res.json();
  } catch {
    return;
  }
  if (viewerCam !== cam) return; // viewer closed or switched while loading
  ptzCam = cam.id;
  ptzPad.hidden = false;
  if (info.presets?.length) {
    ptzPreset.replaceChildren(new Option('Vị trí lưu sẵn', ''),
      ...info.presets.map((p) => new Option(p.name, p.token)));
    ptzPreset.hidden = false;
  }
}

for (const btn of ptzPad.querySelectorAll('[data-dir]')) {
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    btn.setPointerCapture(e.pointerId); // keep getting pointerup even if the finger slides off
    ptzStart(btn.dataset.dir);
  });
  btn.addEventListener('pointerup', ptzStop);
  btn.addEventListener('pointercancel', ptzStop);
  btn.addEventListener('lostpointercapture', ptzStop);
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
}
viewer.addEventListener('keydown', (e) => {
  const dir = PTZ_KEYS[e.key];
  if (!dir || !ptzCam || e.target.tagName === 'SELECT') return;
  e.preventDefault();
  ptzStart(dir);
});
viewer.addEventListener('keyup', (e) => {
  if (PTZ_KEYS[e.key] === ptzDir) ptzStop();
});
window.addEventListener('blur', ptzStop);
window.addEventListener('pagehide', ptzStop);
document.addEventListener('visibilitychange', () => { if (document.hidden) ptzStop(); });
ptzPreset.addEventListener('change', () => {
  if (ptzPreset.value) ptzPost('preset', { token: ptzPreset.value });
  ptzPreset.value = '';
});

// ---------- playback (recordings on the NAS) ----------
// The recorder writes /recordings/<stream>/YYYY-MM-DD_HH-MM-SS.mp4 (local time, 5-minute
// files); nginx lists a folder as JSON. Times are wall-clock strings, no time-zone maths.
const SEGMENT_S = 300;
const DAY_S = 86400;
const REC_NAME = /^(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})\.mp4$/;

const pb = {
  dialog: document.getElementById('playback'),
  cam: document.getElementById('pb-cam'),
  date: document.getElementById('pb-date'),
  video: document.getElementById('pb-video'),
  msg: document.getElementById('pb-msg'),
  time: document.getElementById('pb-time'),
  timeline: document.getElementById('pb-timeline'),
  segs: document.getElementById('pb-segs'),
  head: document.getElementById('pb-head'),
  download: document.getElementById('pb-download'),
  files: [], // all recordings of the selected camera: { date, start, name }
  day: [], // recordings of the selected date, sorted: { start, end, name, live }
  current: -1, // index in pb.day
};
let allCams = [];

const pad = (n) => String(n).padStart(2, '0');
const hms = (s) => `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(Math.floor(s % 60))}`;

// Local date and seconds-of-day in Vietnam, to spot the file still being written.
function nowInVietnam() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh', hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, secs: +p.hour * 3600 + +p.minute * 60 + +p.second };
}

function showPbMsg(text) {
  pb.msg.textContent = text;
  pb.msg.hidden = !text;
}

async function listRecordings(stream, signal) {
  const res = await fetch(`/recordings/${encodeURIComponent(stream)}/`, { cache: 'no-store', signal });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const files = [];
  for (const f of await res.json()) {
    const m = f.type === 'file' && REC_NAME.exec(f.name);
    if (!m || f.size <= 1024) continue;
    const started = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}+07:00`);
    const elapsed = (Date.parse(f.mtime) - started) / 1000;
    files.push({
      date: m[1], start: +m[2] * 3600 + +m[3] * 60 + +m[4], name: f.name,
      duration: elapsed > 0 ? Math.min(elapsed, SEGMENT_S) : SEGMENT_S,
    });
  }
  return files;
}

function buildDay(date) {
  const now = nowInVietnam();
  const day = pb.files.filter((f) => f.date === date).sort((a, b) => a.start - b.start);
  pb.day = day.map((f, i) => {
    const next = day[i + 1]?.start ?? DAY_S;
    const end = Math.min(next, f.start + f.duration, DAY_S);
    // newest file of today whose 5 minutes are not over yet is still being written
    const live = date === now.date && i === day.length - 1 && now.secs < f.start + SEGMENT_S + 30;
    return { start: f.start, end, name: f.name, live };
  });
  pb.segs.replaceChildren(...pb.day.map((s) => {
    const el = document.createElement('div');
    el.className = s.live ? 'pb-seg is-live' : 'pb-seg';
    el.style.left = `${(s.start / DAY_S) * 100}%`;
    el.style.width = `${((s.end - s.start) / DAY_S) * 100}%`;
    return el;
  }));
}

function playSegment(i, offset = 0) {
  const seg = pb.day[i];
  if (!seg) return;
  if (seg.live) {
    showPbMsg('Đoạn này đang được ghi, xem được sau vài phút. Muốn xem ngay thì dùng màn hình trực tiếp.');
    return;
  }
  pb.current = i;
  showPbMsg('');
  const url = `/recordings/${encodeURIComponent(pb.cam.value)}/${seg.name}`;
  pb.download.href = url;
  pb.download.setAttribute('download', `${pb.cam.value}_${seg.name}`);
  pb.video.src = url;
  pb.video.onloadedmetadata = () => {
    if (pb.day[pb.current]?.name !== seg.name) return;
    if (Number.isFinite(pb.video.duration)) {
      const active = pb.day[pb.current];
      active.end = Math.min(active.start + pb.video.duration, DAY_S);
      pb.segs.children[pb.current].style.width = `${(active.end - active.start) / DAY_S * 100}%`;
    }
    if (offset > 0) pb.video.currentTime = Math.min(offset, Math.max(0, pb.video.duration - 1));
    pb.video.play().catch(() => {});
  };
  updateHead();
}

// Play the recording covering second `t` of the day, or the next one after it.
function seekDay(t) {
  let i = pb.day.findIndex((s) => t >= s.start && t < s.end);
  let offset = 0;
  if (i >= 0) offset = t - pb.day[i].start;
  else i = pb.day.findIndex((s) => s.start > t);
  if (i < 0) {
    showPbMsg('Không có bản ghi sau thời điểm này.');
    return;
  }
  playSegment(i, offset);
}

function updateHead() {
  const seg = pb.day[pb.current];
  if (!seg) {
    pb.head.hidden = true;
    pb.time.textContent = pb.day.length ? 'Bấm vào dòng thời gian để xem' : '--:--:--';
    return;
  }
  const t = seg.start + (pb.video.currentTime || 0);
  pb.head.hidden = false;
  pb.head.style.left = `${(t / DAY_S) * 100}%`;
  pb.time.textContent = `${pb.date.value} · ${hms(t)}`;
}

let listing;
let refreshTimer;

function resetPlayback() {
  pb.current = -1;
  pb.video.onloadedmetadata = null;
  pb.video.pause();
  pb.video.removeAttribute('src');
  pb.video.load();
  pb.download.removeAttribute('href');
  pb.download.removeAttribute('download');
  updateHead();
}

function clearCamera() {
  clearTimeout(refreshTimer);
  listing?.abort();
  pb.files = [];
  pb.day = [];
  pb.date.replaceChildren();
  pb.segs.replaceChildren();
  resetPlayback();
}

async function loadCamera(stream, preferDate, refresh = false) {
  if (!refresh) clearCamera();
  const request = new AbortController();
  listing = request;
  if (!refresh) showPbMsg('Đang tải danh sách bản ghi…');
  try {
    const files = await listRecordings(stream, AbortSignal.any([request.signal, AbortSignal.timeout(15000)]));
    if (request.signal.aborted || !pb.dialog.open || stream !== pb.cam.value) return;
    const dates = [...new Set(files.map((f) => f.date))].sort().reverse();
    const date = refresh ? pb.date.value : preferDate;
    const current = pb.day[pb.current];
    pb.files = files;
    pb.date.replaceChildren(...dates.map((d) => new Option(d.split('-').reverse().join('/'), d)));
    if (!dates.length) {
      pb.day = [];
      pb.segs.replaceChildren();
      resetPlayback();
      showPbMsg('Camera này chưa có bản ghi nào.');
      return;
    }
    pb.date.value = dates.includes(date) ? date : dates[0];
    if (refresh && current && pb.date.value === date) {
      const selected = files.find(file => file.name === current.name);
      if (selected && Number.isFinite(pb.video.duration)) selected.duration = pb.video.duration;
      buildDay(date);
      const index = pb.day.findIndex(seg => seg.name === current.name);
      if (index >= 0) {
        pb.current = index;
        updateHead();
        return;
      }
    }
    selectDate();
  } catch (err) {
    if (!request.signal.aborted && !refresh) showPbMsg(`Không đọc được bản ghi: ${err.message}`);
  } finally {
    if (!request.signal.aborted && pb.dialog.open) {
      refreshTimer = setTimeout(() => loadCamera(stream, null, true), 60000);
    }
  }
}

function selectDate() {
  buildDay(pb.date.value);
  resetPlayback();
  showPbMsg('');
  // start at the most recent finished recording of that day
  const last = pb.day.findLastIndex((s) => !s.live);
  if (last >= 0) playSegment(last);
  else updateHead();
}

function openPlayback(cam) {
  if (!allCams.length) return;
  pb.cam.replaceChildren(...allCams.map((c) => new Option(
    `${c.name}${c.location ? ' · ' + c.location : ''}`, c.stream)));
  pb.cam.value = (cam || allCams[0]).stream;
  pb.dialog.showModal();
  loadCamera(pb.cam.value);
}

pb.cam.addEventListener('change', () => loadCamera(pb.cam.value, pb.date.value));
pb.date.addEventListener('change', selectDate);
pb.video.addEventListener('timeupdate', updateHead);
pb.video.addEventListener('ended', () => {
  const next = pb.current + 1;
  if (pb.day[next] && !pb.day[next].live) playSegment(next);
});
pb.video.addEventListener('error', () => {
  if (!pb.video.getAttribute('src')) return;
  showPbMsg('Không phát được đoạn này. File có thể bị lỗi (camera mất kết nối khi đang ghi), '
    + 'hoặc trình duyệt không hỗ trợ H.265. Thử "Tải về" hoặc đoạn khác.');
});
document.getElementById('pb-prev').addEventListener('click', () => {
  if (pb.current > 0) playSegment(pb.current - 1);
});
document.getElementById('pb-next').addEventListener('click', () => {
  if (pb.current < pb.day.length - 1) playSegment(pb.current + 1);
});
pb.timeline.addEventListener('click', (e) => {
  const r = pb.timeline.getBoundingClientRect();
  seekDay(((e.clientX - r.left) / r.width) * DAY_S);
});
pb.timeline.addEventListener('keydown', (e) => {
  const step = { ArrowLeft: -60, ArrowRight: 60, PageUp: -600, PageDown: 600 }[e.key];
  const seg = pb.day[pb.current];
  if (!step || !seg) return;
  e.preventDefault();
  seekDay(seg.start + (pb.video.currentTime || 0) + step);
});
document.getElementById('pb-close').addEventListener('click', () => pb.dialog.close());
pb.dialog.addEventListener('close', clearCamera);
document.getElementById('open-playback').addEventListener('click', () => openPlayback());
document.getElementById('viewer-playback').addEventListener('click', () => {
  const cam = viewerCam;
  viewer.close();
  openPlayback(cam);
});

// ---------- clock ----------
const clock = document.getElementById('clock');
const fmt = new Intl.DateTimeFormat('vi-VN', {
  hour: '2-digit', minute: '2-digit', second: '2-digit',
  day: '2-digit', month: '2-digit', year: 'numeric',
});
const tick = () => { clock.textContent = fmt.format(new Date()); };
tick();
setInterval(tick, 1000);

async function pollRecordings() {
  let status;
  try {
    const res = await fetch('/recordings/status.json', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (res.status === 404 && !document.querySelector('.recording[data-state]')) return;
    if (res.ok) status = await res.json();
  } catch {
    // A failed poll must clear any previous green indicators.
  } finally {
    setTimeout(pollRecordings, 60000);
  }
  const fresh = status && Date.now() / 1000 - status.checked < 180;
  const labels = { ok: 'Đang ghi', pending: 'Chờ kết nối', stale: 'Mất ghi hình' };
  for (const tile of grid.querySelectorAll('.tile')) {
    const camera = status?.cameras?.[tile.dataset.stream];
    const badge = tile.querySelector('.recording');
    badge.dataset.state = fresh && camera ? camera.state : 'unknown';
    badge.textContent = labels[badge.dataset.state] || 'Chưa rõ trạng thái ghi';
    badge.title = camera?.last ? 'Ghi gần nhất ' + fmt.format(new Date(camera.last * 1000)) : '';
  }
}

// ---------- boot ----------
async function main() {
  const cams = await fetch('cameras.json', { cache: 'no-store' }).then(r => r.json());
  allCams = cams;
  const streams = await fetch('/api/streams', { cache: 'no-store', signal: AbortSignal.timeout(8000) })
    .then(r => r.json()).catch(() => ({}));
  grid.dataset.count = String(cams.length);
  for (const cam of cams) renderTile(cam, Boolean(streams[cam.stream]));
  layoutGrid();
  pollRecordings();
}

main().catch((err) => {
  grid.innerHTML = `<p class="tile-empty-hint">Không tải được cấu hình: ${err.message}</p>`;
});
