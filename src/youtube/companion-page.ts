/** The visible companion page. The native YouTube player and its controls are never obscured. */
export function renderCompanionPage(token: string, port: number): string {
  const tokenLiteral = JSON.stringify(token).replace(/</g, '\\u003c');
  const origin = `http://127.0.0.1:${port}`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>TERMUSIC YouTube Player</title>
<style>body{font:16px system-ui,sans-serif;background:#111;color:#eee;margin:24px}main{max-width:720px}#player{width:560px;height:315px;max-width:100%;background:#000}#status{margin-top:14px}</style></head>
<body><main><h1>TERMUSIC YouTube Player</h1><div id="player"></div><p id="status" aria-live="polite">Waiting for TERMUSIC…</p></main>
<script>const TERMUSIC_TOKEN=${tokenLiteral};const TERMUSIC_ORIGIN=${JSON.stringify(origin)};</script>
<script>
(() => {
  const status = document.getElementById('status');
  let player;
  let apiLoaded = false;
  let activeGeneration = 0;
  let activeVideo = '';
  let activeCommand = null;
  let eventQueue = Promise.resolve();
  const completed = new Map();
  const inProgress = new Set();

  function post(message) {
    const request = eventQueue.then(async () => {
      const response = await fetch('/bridge/events', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TERMUSIC_TOKEN },
        body: JSON.stringify(message),
        cache: 'no-store',
      });
      if (!response.ok) throw new Error('Bridge rejected an event (' + response.status + ').');
    });
    eventQueue = request.catch(() => {});
    return request;
  }

  function acknowledge(command, ok, code, payload) {
    if (!command || completed.has(command.requestId)) return;
    completed.set(command.requestId, true);
    inProgress.delete(command.requestId);
    if (completed.size > 512) completed.delete(completed.keys().next().value);
    post({
      type: 'ack',
      requestId: command.requestId,
      generationId: command.generationId,
      ok,
      code,
      payload,
    }).catch(() => {});
    if (activeCommand === command) activeCommand = null;
  }

  function mapState(value) {
    if (value === 1) return 'playing';
    if (value === 2) return 'paused';
    if (value === 3) return 'buffering';
    if (value === 0) return 'ended';
    if (value === 5) return 'cued';
    return 'unstarted';
  }

  function reportState() {
    if (!player || !activeGeneration) return Promise.resolve();
    let rawState;
    try {
      rawState = player.getPlayerState();
    } catch {
      return Promise.resolve();
    }
    const current = Number(player.getCurrentTime?.());
    const duration = Number(player.getDuration?.());
    return post({
      type: 'state',
      generationId: activeGeneration,
      videoId: activeVideo,
      state: mapState(rawState),
      currentTimeMs: Number.isFinite(current) ? Math.max(0, Math.round(current * 1000)) : 0,
      durationMs: Number.isFinite(duration) && duration > 0 ? Math.round(duration * 1000) : null,
    }).catch(() => {});
  }

  async function onState(event) {
    const state = mapState(event.data);
    if (state === 'playing') {
      status.textContent = 'Playing YouTube video.';
      if (activeCommand && ['play', 'resume'].includes(activeCommand.type)) {
        const command = activeCommand;
        await reportState();
        if (activeCommand === command) acknowledge(command, true, 'playing');
        return;
      }
    } else if (state === 'paused') {
      status.textContent = 'Paused.';
      if (activeCommand?.type === 'pause') {
        const command = activeCommand;
        await reportState();
        if (activeCommand === command) acknowledge(command, true, 'paused');
        return;
      }
    } else if (state === 'buffering') {
      status.textContent = 'Buffering…';
    } else if (state === 'ended') {
      status.textContent = 'Video finished.';
    }
    void reportState();
  }

  function onError(event) {
    const code = Number(event.data);
    const reason = code === 2 ? 'Invalid video ID.'
      : code === 5 ? 'The browser could not play this video.'
        : code === 100 ? 'This video is unavailable, private, or deleted.'
          : code === 101 || code === 150 ? 'The owner does not allow this video to play in embedded players.'
            : code === 153 ? 'YouTube could not verify the player origin.'
              : 'YouTube player error ' + code + '.';
    status.textContent = reason;
    if (activeCommand) acknowledge(activeCommand, false, 'player-error', { message: reason, playerCode: code });
    post({
      type: 'state', generationId: activeGeneration, videoId: activeVideo,
      state: 'error', currentTimeMs: 0, durationMs: null, error: reason,
    }).catch(() => {});
  }

  function onReady() {
    status.textContent = 'Connected to TERMUSIC. The YouTube player is ready.';
    if (activeCommand?.type === 'play' && Date.now() < activeCommand.expiresAt) {
      try {
        player.setVolume(activeCommand.payload.volume ?? 100);
        player.playVideo();
      } catch (error) {
        acknowledge(activeCommand, false, 'player-error', { message: String(error).slice(0, 300) });
      }
    }
  }

  function onAutoplayBlocked() {
    if (activeCommand && ['play', 'resume'].includes(activeCommand.type)) {
      status.textContent = 'Autoplay was blocked. Click Play in the visible YouTube player.';
      acknowledge(activeCommand, false, 'autoplay-blocked');
    }
  }

  function createPlayer(videoId) {
    player = new YT.Player('player', {
      width: '560',
      height: '315',
      videoId,
      playerVars: { enablejsapi: 1, origin: TERMUSIC_ORIGIN, playsinline: 1 },
      events: { onReady, onStateChange: (event) => { void onState(event).catch(() => {}); }, onError, onAutoplayBlocked },
    });
  }

  window.onYouTubeIframeAPIReady = () => {
    apiLoaded = true;
    status.textContent = 'YouTube Player API loaded. Waiting for TERMUSIC…';
  };

  function validCommand(command) {
    if (!command || Object.keys(command).sort().join(',') !== 'expiresAt,generationId,payload,requestId,type'
      || typeof command.requestId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(command.requestId)
      || !Number.isSafeInteger(command.generationId) || command.generationId < 1
      || !Number.isSafeInteger(command.expiresAt) || !command.payload
      || typeof command.payload !== 'object' || Array.isArray(command.payload)) return false;
    const keys = Object.keys(command.payload);
    if (command.type === 'play') return keys.includes('videoId')
      && keys.every((key) => key === 'videoId' || key === 'volume')
      && typeof command.payload.videoId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(command.payload.videoId)
      && (command.payload.volume === undefined || (Number.isInteger(command.payload.volume) && command.payload.volume >= 0 && command.payload.volume <= 100));
    if (command.type === 'seek') return keys.length === 1 && keys[0] === 'timeSeconds'
      && Number.isFinite(command.payload.timeSeconds) && command.payload.timeSeconds >= 0;
    if (command.type === 'set-volume') return keys.length === 1 && keys[0] === 'volume'
      && Number.isInteger(command.payload.volume) && command.payload.volume >= 0 && command.payload.volume <= 100;
    return ['pause', 'resume', 'stop', 'get-state'].includes(command.type) && keys.length === 0;
  }

  async function execute(command) {
    if (!validCommand(command) || Date.now() >= command.expiresAt
      || completed.has(command.requestId) || inProgress.has(command.requestId)) return;
    if (command.generationId < activeGeneration) return;
    inProgress.add(command.requestId);
    activeGeneration = command.generationId;
    try {
      if (command.type === 'play') {
        activeVideo = command.payload.videoId;
        activeCommand = command;
        status.textContent = 'Loading YouTube video…';
        if (player) {
          player.setVolume(command.payload.volume ?? 100);
          player.loadVideoById({ videoId: activeVideo });
        }
        else createPlayer(activeVideo);
      } else if (command.type === 'resume') {
        activeCommand = command;
        if (player.getPlayerState() === YT.PlayerState.PLAYING) {
          reportState().then(() => acknowledge(command, true, 'playing')).catch(() => {});
        } else {
          player.playVideo();
        }
      } else if (command.type === 'pause') {
        activeCommand = command;
        player.pauseVideo();
        if (player.getPlayerState() === YT.PlayerState.PAUSED) acknowledge(command, true, 'paused');
      } else if (command.type === 'stop') {
        player.stopVideo();
        acknowledge(command, true, 'stopped');
        reportState();
      } else if (command.type === 'seek') {
        player.seekTo(command.payload.timeSeconds, true);
        acknowledge(command, true, 'seeked');
        reportState();
      } else if (command.type === 'set-volume') {
        player.setVolume(command.payload.volume);
        acknowledge(command, true, 'volume-set', { volume: player.getVolume() });
      } else if (command.type === 'get-state') {
        reportState();
        acknowledge(command, true, 'state', {
          state: mapState(player.getPlayerState()),
          currentTimeMs: Math.round(player.getCurrentTime() * 1000),
          durationMs: Math.round(player.getDuration() * 1000),
        });
      }
    } catch (error) {
      status.textContent = 'YouTube player command failed.';
      acknowledge(command, false, 'player-error', { message: String(error).slice(0, 300) });
    }
  }

  async function poll() {
    while (true) {
      try {
        if (!apiLoaded) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          continue;
        }
        const response = await fetch('/bridge/commands', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TERMUSIC_TOKEN },
          body: '{}', cache: 'no-store',
        });
        if (!response.ok) throw new Error('Bridge disconnected.');
        const envelope = await response.json();
        if (envelope.command) await execute(envelope.command);
      } catch {
        status.textContent = 'TERMUSIC connection interrupted. Reconnect from the terminal.';
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
  }

  setInterval(() => {
    if (player) reportState();
    post({
      type: 'heartbeat', generationId: activeGeneration,
      state: player ? mapState(player.getPlayerState()) : 'initializing',
    }).catch(() => {});
  }, 5000);
  poll();
})();
</script><script async src="https://www.youtube.com/iframe_api"></script></body></html>`;
}
