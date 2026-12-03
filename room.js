"use strict";

const $ = id => document.getElementById(id);
const now = () => performance.now();
const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const peerId = code => "pulseroom-v1-" + code;
const connections = new Set();
let peer, uplink, hosting = false, roomCode = "", members = 1, connectTimer;
let state = blank(), widget, ready = false, lastBroadcast = 0, loadingTimer;
let guestSyncSequence = 0, lastPlayTry = -Infinity, seeking = false;
let guestPlaying = false;
let queue = [], queueSupported = true, finished = false;

function blank() {
  return { track: "", epoch: "", playing: false, position: 0, duration: 0, at: now() };
}
function position() {
  const elapsed = state.playing ? now() - state.at : 0;
  return Math.min(state.duration || Infinity, Math.max(0, state.position + elapsed));
}
function anchor(ms) {
  state.position = Math.max(0, ms);
  state.at = now();
}
function canonical(input) {
  try {
    const u = new URL(input);
    if (u.protocol !== "https:" || !["soundcloud.com", "www.soundcloud.com", "m.soundcloud.com"].includes(u.hostname)) return "";
    if (!/^\/[\w-]+\/[\w-]+\/?$/.test(u.pathname) || /^\/(?:discover|search|you|charts|stations|stream|tags)(?:\/|$)/.test(u.pathname)) return "";
    return "https://soundcloud.com" + u.pathname.replace(/\/$/, "");
  } catch { return ""; }
}
function onlineCount() {
  $("count").textContent = String(members);
}
function updateTransport() {
  $("toggle").textContent = state.playing ? "Пауза для всех" : "Играть для всех";
  $("toggle").disabled = !ready;
  $("seek").disabled = !ready || !state.duration;
  $("seek").max = state.duration || 1;
  const ms = seeking ? Number($("seek").value) : position();
  if (!seeking) $("seek").value = ms;
  const seconds = Math.floor(ms / 1000);
  $("clock").textContent = Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}
function renderQueue() {
  const rows = queue.map(url => {
    const [, artist, track] = new URL(url).pathname.split("/");
    const row = document.createElement("li");
    const link = document.createElement("a");
    link.href = url; link.target = "_blank"; link.rel = "noopener noreferrer";
    link.textContent = track.replaceAll("-", " ");
    const by = document.createElement("small");
    by.textContent = artist;
    row.append(link, by);
    return row;
  });
  $("queueList").replaceChildren(...rows);
  $("queueEmpty").hidden = queue.length > 0;
  $("queueEmpty").textContent = queueSupported ? "Пока ничего. Добавь трек по ссылке." :
    "Для общей очереди ведущему нужно обновить сайт или расширение и создать новую комнату.";
  $("addTrack").disabled = !queueSupported;
  $("nextTrack").hidden = !queue.length;
}
function snapshot(includeQueue) {
  return { type: "state", track: state.track, epoch: state.epoch, playing: state.playing,
    position: position(), duration: state.duration, members, queueSupported: true,
    ...(includeQueue ? { queue } : {}) };
}
function broadcast(includeQueue = false) {
  if (!hosting) return;
  lastBroadcast = now();
  const message = snapshot(includeQueue);
  if (includeQueue) renderQueue();
  for (const conn of connections) if (conn.open) conn.send(message);
  updateTransport();
}
function setPlayerMessage(text) { $("playerStatus").textContent = text; }
function clearPlayer() {
  clearTimeout(loadingTimer);
  ready = false;
  guestPlaying = false;
  lastPlayTry = -Infinity;
  guestSyncSequence++;
  if (widget) {
    for (const event of Object.values(SC.Widget.Events)) widget.unbind(event);
    widget = null;
  }
  $("player").replaceChildren();
  setPlayerMessage("");
}
function syncGuest(force = false) {
  if (hosting || !ready || !widget) return;
  const current = widget, sequence = ++guestSyncSequence;
  current.getPosition(ms => {
    if (widget !== current || sequence !== guestSyncSequence || !Number.isFinite(ms)) return;
    const target = position();
    if (Math.abs(ms - target) > (force ? 250 : 1250)) current.seekTo(target);
    if (!state.playing && guestPlaying) current.pause();
    if (state.playing && !guestPlaying && now() - lastPlayTry > 3000) {
      lastPlayTry = now();
      current.play();
      setPlayerMessage("Если звука нет, нажми ▶ в самом плеере SoundCloud.");
    }
  });
}
function mountPlayer(autoplay = false) {
  clearPlayer();
  $("empty").hidden = !!state.track;
  $("controls").hidden = !state.track;
  if (!state.track) return;
  const iframe = document.createElement("iframe");
  iframe.title = "Плеер SoundCloud";
  iframe.allow = "autoplay; encrypted-media";
  iframe.src = "https://w.soundcloud.com/player/?" + new URLSearchParams({
    url: state.track, auto_play: "false", color: "#e8884d", single_active: "false", show_reposts: "false"
  });
  $("player").append(iframe);
  const current = widget = SC.Widget(iframe), E = SC.Widget.Events;
  const on = (event, fn) => current.bind(event, data => { if (widget === current) fn(data); });
  setPlayerMessage("Загружаем трек…");
  loadingTimer = setTimeout(() => setPlayerMessage("Плеер не ответил. Проверь доступ к SoundCloud или открой другой трек."), 15000);
  on(E.READY, () => {
    clearTimeout(loadingTimer);
    ready = true;
    setPlayerMessage("Общие кнопки под плеером управляют музыкой у всех.");
    current.getDuration(ms => {
      if (current !== widget || !hosting || !Number.isFinite(ms)) return;
      state.duration = ms;
      broadcast();
    });
    updateTransport();
    if (hosting) {
      broadcast();
      if (autoplay) {
        setPlayerMessage("Запускаем следующий трек. Если звука нет, нажми ▶ в плеере.");
        current.play();
      }
    } else syncGuest(true);
  });
  on(E.ERROR, () => {
    clearTimeout(loadingTimer);
    if (hosting) {
      const keepPlaying = autoplay || state.playing;
      if (queue.length) {
        $("notice").textContent = "SoundCloud не открыл трек. Переходим к следующему в очереди.";
        advance(keepPlaying);
        return;
      }
      finished = true; anchor(position()); state.playing = false; broadcast();
    }
    ready = false; updateTransport();
    setPlayerMessage("SoundCloud не воспроизводит этот трек. Проверь ссылку или выбери другой.");
  });
  on(E.PLAY, data => {
    guestPlaying = true;
    setPlayerMessage("Общие кнопки под плеером управляют музыкой у всех.");
    if (!hosting) { syncGuest(true); return; }
    finished = false;
    anchor(Number.isFinite(data?.currentPosition) ? data.currentPosition : position());
    state.playing = true; broadcast();
  });
  on(E.PAUSE, data => {
    guestPlaying = false;
    if (!hosting) return;
    anchor(Number.isFinite(data?.currentPosition) ? data.currentPosition : position());
    state.playing = false; broadcast();
  });
  on(E.SEEK, data => {
    if (hosting && Number.isFinite(data?.currentPosition)) { anchor(data.currentPosition); broadcast(); }
  });
  on(E.PLAY_PROGRESS, data => {
    if (!hosting || !Number.isFinite(data?.currentPosition)) return;
    anchor(data.currentPosition);
    if (now() - lastBroadcast > 1000) broadcast();
  });
  on(E.FINISH, () => {
    guestPlaying = false;
    if (!hosting) return;
    if (queue.length) { advance(true); return; }
    finished = true; state.playing = false; anchor(0); broadcast();
  });
}
function selectTrack(url, autoplay) {
  finished = false;
  state = { ...blank(), track: url, epoch: crypto.randomUUID() };
  mountPlayer(autoplay); broadcast(true);
}
function advance(autoplay) {
  if (queue.length) selectTrack(queue.shift(), autoplay);
}
function acceptSnapshot(s) {
  if (!s || s.type !== "state" || typeof s.track !== "string" ||
      (s.track && canonical(s.track) !== s.track) || typeof s.epoch !== "string" ||
      !Number.isFinite(s.position) || !Number.isFinite(s.duration) || typeof s.playing !== "boolean") return;
  const changed = s.epoch !== state.epoch, jumped = Math.abs(position() - s.position) > 400;
  const toggled = state.playing !== s.playing;
  state = { track: s.track, epoch: s.epoch, position: s.position, playing: s.playing, duration: s.duration, at: now() };
  members = s.members; onlineCount();
  if (Array.isArray(s.queue)) {
    queue = s.queue.filter(url => typeof url === "string" && canonical(url) === url && url);
    queueSupported = true;
    renderQueue();
  } else if (queueSupported !== (s.queueSupported === true)) {
    queueSupported = s.queueSupported === true;
    renderQueue();
  }
  if (changed) mountPlayer();
  else syncGuest(jumped || toggled);
  updateTransport();
}
function applyCommand(cmd) {
  if (!cmd || cmd.type !== "command") return;
  // Appends belong to the room, even if the song changes while a request is in flight.
  if (cmd.action === "enqueue" || cmd.action === "track") {
    const url = canonical(cmd.url);
    if (!url) return;
    if (!state.track || finished) selectTrack(url, finished);
    else { queue.push(url); broadcast(true); }
    return;
  }
  if (cmd.epoch !== state.epoch) return;
  if (cmd.action === "next") { advance(state.playing || !ready); return; }
  if (!ready) return;
  if (cmd.action === "play") {
    widget.play();
    setPlayerMessage("Если запуск заблокирован, нажми ▶ в плеере SoundCloud у ведущего.");
  } else if (cmd.action === "pause") widget.pause();
  else if (cmd.action === "seek" && Number.isFinite(cmd.ms) && state.duration > 0) {
    const ms = Math.max(0, Math.min(state.duration, cmd.ms));
    widget.seekTo(ms); anchor(ms); broadcast();
  }
}
function command(action, fields = {}) {
  const message = { type: "command", epoch: state.epoch, action, ...fields };
  if (hosting) applyCommand(message); else if (uplink?.open) uplink.send(message);
}
function busy(value) {
  $("create").disabled = value;
  $("joinForm").querySelector("button").disabled = value;
}
function enter() {
  clearTimeout(connectTimer); busy(false);
  $("joining").hidden = true;
  $("lobby").hidden = true; $("room").hidden = false;
  const invite = new URL(location.pathname, location.origin);
  invite.hash = "room=" + roomCode;
  $("inviteUrl").value = invite.href;
  history.replaceState(null, "", invite);
  $("roomCode").textContent = roomCode.slice(0, 4) + "-" + roomCode.slice(4);
  $("role").textContent = hosting ? "Ты ведёшь комнату" : "Ты в гостях";
  $("notice").textContent = "";
  onlineCount(); updateTransport();
}
function leave(message = "") {
  clearTimeout(connectTimer);
  const old = peer; peer = null; uplink = null;
  connections.clear(); old?.destroy();
  hosting = false; roomCode = ""; members = 1; state = blank(); seeking = false;
  queue = []; queueSupported = true; finished = false; renderQueue();
  mountPlayer(); busy(false);
  $("joining").hidden = true; $("inviteUrl").hidden = true;
  if (!message) history.replaceState(null, "", location.pathname);
  $("lobby").hidden = false; $("room").hidden = true;
  $("notice").textContent = message;
}
function start(isHost, code) {
  if (peer) return;
  hosting = isHost; roomCode = code; busy(true);
  $("notice").textContent = "Устанавливаем соединение…";
  const local = peer = new Peer(isHost ? peerId(code) : undefined, { debug: 0 });
  const active = fn => (...args) => { if (peer === local) fn(...args); };
  connectTimer = setTimeout(active(() => leave("Соединение не установлено. Проверь код и попробуй другую сеть.")), 25000);
  local.on("connection", active(conn => {
    if (!hosting) { conn.close(); return; }
    conn.on("open", active(() => {
      connections.add(conn); members = 1 + connections.size; onlineCount(); broadcast(true);
    }));
    conn.on("data", active(data => { if (connections.has(conn)) applyCommand(data); }));
    const drop = active(() => {
      if (connections.delete(conn)) { members = 1 + connections.size; onlineCount(); broadcast(); }
    });
    conn.on("close", drop); conn.on("error", drop);
  }));
  local.on("open", active(() => {
    if (!$("room").hidden) { $("notice").textContent = ""; return; }
    if (hosting) { enter(); return; }
    const conn = uplink = local.connect(peerId(code), { reliable: true, serialization: "json" });
    conn.on("open", active(enter));
    conn.on("data", active(acceptSnapshot));
    conn.on("close", active(() => leave("Связь с ведущим закрыта. Можно войти снова по коду.")));
    conn.on("error", active(() => leave("Не удалось связаться с ведущим. Проверь код и сеть.")));
  }));
  local.on("disconnected", active(() => {
    $("notice").textContent = "Связь с сервисом подключения прервалась. Пробуем снова…";
    setTimeout(active(() => { if (local.disconnected && !local.destroyed) local.reconnect(); }), 1500);
  }));
  local.on("error", active(error => {
    if (!$("room").hidden && !local.destroyed && ["network", "socket-error", "peer-unavailable"].includes(error.type)) {
      $("notice").textContent = "Сервис подключения временно недоступен."; return;
    }
    leave(error.type === "peer-unavailable" ? "Комната не найдена. Проверь код и попроси ведущего оставить вкладку открытой." :
      "Не удалось подключиться к PeerJS. Попробуй ещё раз или смени сеть.");
  }));
}
$("create").onclick = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  start(true, Array.from(bytes, byte => alphabet[byte % alphabet.length]).join(""));
};
$("joinForm").onsubmit = event => {
  event.preventDefault();
  const code = $("code").value.toUpperCase().replace(/[\s-]/g, "");
  if (code.length !== 8 || !Array.from(code).every(c => alphabet.includes(c))) {
    $("notice").textContent = "В коде должно быть восемь латинских букв или цифр."; return;
  }
  start(false, code);
};
$("leave").onclick = () => leave();
$("copy").onclick = async () => {
  const field = $("inviteUrl");
  try {
    await navigator.clipboard.writeText(field.value);
    $("notice").textContent = "Ссылка скопирована. Отправь её друзьям.";
  } catch {
    field.hidden = false; field.focus(); field.select();
    $("notice").textContent = "Скопируй выделенную ссылку и отправь её друзьям.";
  }
};
$("trackForm").onsubmit = event => {
  event.preventDefault();
  const url = canonical($("track").value.trim());
  if (!url) { $("notice").textContent = "Вставь полный адрес отдельного трека вида https://soundcloud.com/автор/трек."; return; }
  if (!queueSupported) return;
  $("notice").textContent = ""; command("enqueue", { url }); $("track").value = "";
};
$("nextTrack").onclick = () => command("next");
$("toggle").onclick = () => {
  if (!hosting && !state.playing && ready) widget.play();
  command(state.playing ? "pause" : "play");
};
$("seek").oninput = () => { seeking = true; updateTransport(); };
$("seek").onchange = () => { seeking = false; command("seek", { ms: Number($("seek").value) }); };
$("seek").onblur = () => { seeking = false; };
setInterval(() => {
  if ($("room").hidden) return;
  if (hosting && now() - lastBroadcast > 1400) broadcast();
  updateTransport();
}, 500);

function openInvitation() {
  const code = new URLSearchParams(location.hash.slice(1)).get("room");
  if (code === null) return;
  if (code.length !== 8 || !Array.from(code).every(c => alphabet.includes(c))) {
    $("notice").textContent = "В ссылке ошибка. Попроси друга отправить приглашение ещё раз.";
    return;
  }
  if (peer && roomCode === code) return;
  if (peer) leave("Открываем приглашение…");
  $("code").value = code;
  $("lobby").hidden = true; $("joining").hidden = false;
  start(false, code);
}
window.addEventListener("hashchange", openInvitation);
openInvitation();
