import React from 'react';
import { clamp, clipFraming, clipSourceTime, normalizeTransition, previewTransitionOpacity, timelineItemIndex, videoGain } from '../../server/lib/editor_shared/videoTimeline.mjs';
import { previewAudioWindow, sharesPreviewClock } from './utils/videoPreviewAudio.mjs';
import VideoPreviewCaption from './VideoPreviewCaption';

const blank = item => item?.clip.kind === 'blank';
const failed = media => media?.error && !media.crossOrigin;

function PreviewMedia({ audio, url, index, mediaRef, context, time, speed = 1, gain, playing, primary, style, onChange, onLimited, onPlaybackEvent, audioTrack, readAudioClock, registerAudio }) {
  const element = React.useRef(null);
  const aligned = React.useRef(null);
  const wasPlaying = React.useRef(false);
  const blockedAudioPlay = React.useRef(null);
  const graph = React.useRef(null);
  const [native, setNative] = React.useState(false);
  const bind = React.useCallback(node => {
    const previous = element.current;
    element.current = node;
    if (previous && previous !== node) {
      previous.pause();
      queueMicrotask(() => {
        if (element.current === previous) return;
        previous.removeAttribute('src');
        previous.load();
      });
    }
  }, []);
  React.useLayoutEffect(() => {
    if (audio) return undefined;
    const node = element.current;
    mediaRef(index, node);
    return () => mediaRef(index, null);
  }, [audio, index, mediaRef, native]);

  React.useLayoutEffect(() => {
    const media = element.current;
    if (!context || native || !media) return undefined;
    let connected = graph.current;
    try {
      if (connected?.media !== media) {
        const level = context.createGain();
        level.gain.value = 0;
        connected = { media, level, input: context.createMediaElementSource(media) };
      }
      connected.input.connect(connected.level);
      connected.level.connect(context.destination);
      graph.current = connected;
    } catch {
      connected?.input.disconnect();
      connected?.level.disconnect();
      setNative(true);
      return undefined;
    }
    return () => {
      connected.input.disconnect();
      connected.level.disconnect();
    };
  }, [context, native]);

  const sync = React.useCallback(() => {
    const media = element.current;
    if (!media || media.error) return;
    const clock = audio ? readAudioClock() : null;
    const live = audio
      ? clock.running && !clock.sharedKeys.has(audioTrack.key) && clock.time >= audioTrack.start && clock.time < audioTrack.end
      : playing;
    const desired = audio ? audioTrack.inPoint + clamp(clock.time - audioTrack.start, 0, audioTrack.end - audioTrack.start) : time;
    const level = !native && graph.current?.media === media ? graph.current.level : null;
    if (level && Math.abs(level.gain.value - gain) > 0.0001) level.gain.value = gain;
    if (native && live && gain > 1 && (!audio || !wasPlaying.current)) onLimited('gain');
    const volume = level ? 1 : Math.min(gain, 1);
    if (media.volume !== volume) media.volume = volume;
    if (media.muted !== (gain === 0)) media.muted = gain === 0;
    if (!live) {
      if (audio) blockedAudioPlay.current = null;
      if (!media.paused) media.pause();
    }
    if (!media.readyState) return;
    if (media.playbackRate !== speed) media.playbackRate = speed;
    const position = Math.min(desired, media.duration || desired);
    const distance = Math.abs(media.currentTime - position);
    if (audio) {
      // Leave a primed player at its in-point until the master reaches the cut.
      // On late loading or a seek, align against the latest master position.
      const tolerance = live && wasPlaying.current ? 0.065 : live ? 0.025 : 0.015;
      if (!media.seeking && distance > tolerance) media.currentTime = position;
    } else if (aligned.current !== media || (live && !wasPlaying.current) || distance > (live ? (primary ? 0.22 : 0.12) : 0.025)) {
      aligned.current = media;
      if (distance > 0.001) media.currentTime = position;
    }
    wasPlaying.current = live;
    if (live && media.paused && (!audio || blockedAudioPlay.current !== media)) media.play().catch(error => {
      if (error.name === 'AbortError' || media !== element.current) return;
      if (audio) blockedAudioPlay.current = media;
      onLimited(primary ? 'master' : 'playback');
    });
  }, [audio, audioTrack, readAudioClock, gain, native, onLimited, playing, primary, speed, time]);
  React.useLayoutEffect(sync, [sync, context]);
  React.useLayoutEffect(() => {
    if (audio) return registerAudio(audioTrack.key, sync);
    return undefined;
  }, [audio, audioTrack, registerAudio, sync]);

  const notify = () => {
    sync();
    onChange?.();
  };
  const mediaProps = {
    ref: bind, crossOrigin: native ? undefined : 'anonymous',
    src: url, preload: 'auto', onLoadedMetadata: notify, onLoadedData: onChange,
    onCanPlay: audio ? sync : onChange, onSeeked: audio ? sync : onChange,
    onWaiting: onPlaybackEvent, onPlaying: onPlaybackEvent, onSeeking: onChange,
    onEnded: onChange,
    onError: () => {
      if (!native) setNative(true);
      else if (audio) onLimited('playback');
      onChange?.();
    },
  };
  // A failed CORS load retries on a fresh native element. Never bind an opaque
  // response to Web Audio, which would replace its sound with silence.
  const key = native ? 'native' : 'cors';
  return audio
    ? <audio key={key} {...mediaProps} data-preview-audio="" />
    : <video key={key} {...mediaProps} playsInline style={style} data-preview-video="" />;
}

const AudioPreviewMedia = React.memo(PreviewMedia);

function getPreviewFrame(offsets, sources, time, limited, playing) {
  const index = Math.max(0, timelineItemIndex(offsets, time));
  const item = offsets[index];
  const previous = offsets[index - 1];
  const overlap = item?.overlap > 0 && time < previous?.end;
  const layers = [];
  const layer = (part, slot) => ({
    part, slot, url: sources.get(part.clip.sourceId)?.url || '', time: clipSourceTime(part, time),
  });
  const current = item && layer(item, index);
  if (current) {
    if (overlap && !limited) layers.push(layer(previous, index - 1));
    layers.push(current);
    const next = offsets[index + 1];
    if (playing && !overlap && !limited && next?.overlap > 0 && next.start - time <= 0.6) layers.push(layer(next, index + 1));
  }
  return { overlap, current, layers };
}

export default React.forwardRef(function VideoPreview({
  offsets, sources, audioClips, caption, playhead, playing, duration, width, height, onTime, onStop,
}, ref) {
  const media = React.useRef(new Map());
  const contextRef = React.useRef(null);
  const [context, setContext] = React.useState(null);
  const [audioLimited, setAudioLimited] = React.useState(false);
  const [playbackLimited, setPlaybackLimited] = React.useState(false);
  const [canMix, setCanMix] = React.useState(false);
  const [reload, setReload] = React.useState(null);
  const waiting = React.useRef(new WeakSet());
  const [, refresh] = React.useReducer(count => count + 1, 0);
  const reduced = navigator.connection?.saveData === true || navigator.hardwareConcurrency === 1 || navigator.hardwareConcurrency === 2;
  const byId = React.useMemo(() => new Map(sources.map(source => [source.id, source])), [sources]);
  const { current, overlap, layers } = getPreviewFrame(offsets, byId, playhead, reduced, playing);
  const outgoing = overlap && !reduced && layers[0] !== current ? layers[0] : null;
  const master = outgoing && (blank(outgoing.part) || outgoing.url) ? outgoing : current;
  const masterVideo = media.current.get(master?.slot);
  const masterKey = master && `${master.part.clip.id}:${master.url}`;
  const masterFailed = failed(masterVideo);
  const masterMissing = !master || (!master.url && !blank(master.part));
  const clockReady = blank(master?.part) || (masterVideo && masterVideo.readyState >= 3 &&
    !masterVideo.paused && !masterVideo.seeking && !waiting.current.has(masterVideo));
  const frameAvailable = layer => {
    const video = media.current.get(layer.slot);
    return blank(layer.part) || (!!video && video.readyState >= 2 && !video.seeking && Math.abs(video.currentTime - layer.time) < 0.17);
  };
  const blend = Boolean(outgoing && frameAvailable(outgoing) && frameAvailable(current));
  const progress = blend ? clamp((playhead - current.part.start) / current.part.overlap, 0, 1) : 0;
  const transition = normalizeTransition(current?.part.clip.transition);
  const { incoming: incomingOpacity, solid: solidOpacity } = previewTransitionOpacity(transition, progress);
  const mediaRef = React.useCallback((index, node) => {
    if (node) media.current.set(index, node);
    else media.current.delete(index);
    refresh();
  }, []);
  const onPlaybackEvent = React.useCallback(event => {
    const video = event.currentTarget;
    if (event.type === 'waiting') waiting.current.add(video);
    else waiting.current.delete(video);
    refresh();
  }, []);
  const active = React.useRef(null);
  active.current = { master, playhead, overlap };
  const audioPlayers = React.useRef(new Map());
  const audioClock = React.useRef({ time: playhead, running: false, sharedKeys: new Set() });
  const audioPlan = React.useRef(null);
  const appliedAudioWindow = React.useRef(null);
  const previousUiTime = React.useRef(playhead);
  const publishedUiTime = React.useRef(null);
  const readAudioClock = React.useCallback(() => audioClock.current, []);
  const registerAudio = React.useCallback((key, sync) => {
    audioPlayers.current.set(key, sync);
    return () => audioPlayers.current.delete(key);
  }, []);

  const audioTracks = React.useMemo(() => audioClips.flatMap((clip, index) => {
    const url = byId.get(clip.sourceId)?.url;
    const start = Number(clip.timelineStart) || 0;
    const inPoint = Number(clip.inPoint) || 0;
    const end = Math.min(duration, start + Number(clip.outPoint) - inPoint);
    const gain = videoGain(clip, 0.35);
    return url && gain && end > start ? [{ key: `${clip.id || index}:${url}`, clip, url, start, inPoint, end, gain }] : [];
  }).sort((left, right) => left.start - right.start), [audioClips, byId, duration]);
  const mayShare = master?.url && (canMix ? masterVideo?.crossOrigin === 'anonymous'
    : !playing && masterVideo?.crossOrigin !== null);
  const sharedKeys = new Set(mayShare ? audioTracks.filter(track => track.url === master.url &&
    sharesPreviewClock(track.clip, master.part, offsets[master.slot + 1], duration)).map(track => track.key) : []);
  // A seek can move the UI playhead independently of the media clock.
  const externalSeek = previousUiTime.current !== playhead && publishedUiTime.current !== playhead;
  const audioTime = playing && !externalSeek ? audioClock.current.time : playhead;
  const audioWindow = previewAudioWindow(audioTracks, audioTime, sharedKeys);

  const syncPreviewAudio = React.useCallback((time, ready) => {
    const { playing, sharedKeys, tracks } = audioPlan.current;
    audioClock.current = { time, running: playing && ready, sharedKeys };
    // Most ticks only touch mounted media. React is needed when a player enters
    // or leaves the preload window, or when a shared V1/A1 gain changes.
    const next = previewAudioWindow(tracks, time, sharedKeys);
    const applied = appliedAudioWindow.current;
    if (!applied || next.sharedGain !== applied.sharedGain || next.items.length !== applied.items.length ||
        next.items.some((track, index) => track !== applied.items[index])) {
      appliedAudioWindow.current = next;
      refresh();
    }
    for (const sync of audioPlayers.current.values()) sync();
  }, []);

  React.useLayoutEffect(() => {
    previousUiTime.current = playhead;
    audioPlan.current = { playing, sharedKeys, tracks: audioTracks };
    appliedAudioWindow.current = audioWindow;
    syncPreviewAudio(audioTime, Boolean(clockReady && !masterFailed));
  });


  React.useImperativeHandle(ref, () => ({
    activateAudio() {
      setPlaybackLimited(false);
      setAudioLimited(false);
      try {
        const Audio = window.AudioContext || window.webkitAudioContext;
        if (!Audio) return setAudioLimited(true);
        const audio = contextRef.current ||= new Audio();
        setCanMix(true);
        audio.resume().then(() => {
          if (contextRef.current !== audio) return;
          if (audio.state === 'running') setContext(audio);
          else { setCanMix(false); setAudioLimited(true); }
        }, () => { setCanMix(false); setAudioLimited(true); });
      } catch { setCanMix(false); setAudioLimited(true); }
    },
  }), []);
  React.useEffect(() => () => {
    const context = contextRef.current;
    contextRef.current = null;
    context?.close().catch(() => {});
  }, []);
  React.useEffect(() => {
    if (!playing && context) context.suspend().catch(() => {});
  }, [context, playing]);

  React.useEffect(() => {
    if (!playing) return undefined;
    if (masterFailed || masterMissing) { onStop(false); return undefined; }
    if (!clockReady && !masterVideo?.ended) return undefined;
    let frame;
    let audioBoundary;
    let previous = performance.now();
    let published = previous;
    let blankTime = active.current.playhead;
    let lastSlot;
    const tick = now => {
      window.clearTimeout(audioBoundary);
      const state = active.current;
      const { master, playhead } = state;
      if (!master || (!master.url && !blank(master.part))) { onStop(false); return; }
      const { part, slot } = master;
      if (slot !== lastSlot || Math.abs(blankTime - playhead) > 0.18) blankTime = playhead;
      lastSlot = slot;
      const elapsed = clamp((now - previous) / 1000, 0, 0.1);
      previous = now;
      const video = media.current.get(slot);
      if (failed(video)) { onStop(false); return; }
      const speed = clamp(part.clip.speed || 1, 0.25, 4);
      let time = playhead;
      if (blank(part)) time = blankTime += elapsed;
      else if (video?.ended) time = part.end;
      else if (video?.readyState && !video.paused && !video.seeking) {
        time = part.start + (video.currentTime - Number(part.clip.inPoint ?? part.clip.start ?? 0)) / speed;
      }
      const end = time >= part.end - 0.001;
      const nextTime = end ? part.end : time;
      const ready = blank(part) || Boolean(video && video.readyState >= 3 && !video.paused &&
        !video.seeking && !waiting.current.has(video));
      syncPreviewAudio(ready || end ? nextTime : audioClock.current.time, ready && nextTime < duration);
      if (end || (now - published >= (state.overlap ? 32 : 66) && time > playhead + 0.001)) {
        published = now;
        publishedUiTime.current = nextTime;
        onTime(nextTime);
      }
      if (end && part.end >= duration - 0.001) { onStop(false); return; }
      frame = window.requestAnimationFrame(tick);
      // A display frame can arrive after an entire audio cut. Race the next
      // frame with a wake-up, always re-reading the master before play/pause.
      if (ready && !end && !blank(part)) {
        let cut = Infinity;
        for (const track of appliedAudioWindow.current.items) {
          cut = Math.min(cut, time < track.start ? track.start : track.end);
        }
        if (cut <= part.end && cut - time <= 0.15) {
          audioBoundary = window.setTimeout(() => {
            window.cancelAnimationFrame(frame);
            tick(performance.now());
          }, Math.max(4, (cut - time) * 1000));
        }
      }
    };
    frame = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(audioBoundary);
    };
  }, [clockReady, duration, masterFailed, masterMissing, masterKey, masterVideo?.ended, onStop, onTime, playing, syncPreviewAudio]);

  const onLimited = React.useCallback(reason => {
    if (reason === 'gain') setAudioLimited(true);
    else {
      setPlaybackLimited(true);
      if (reason === 'master') onStop(false);
    }
  }, [onStop]);
  const safeAudio = (gain, url) => playing && gain > 1 && !!url;
  const highGain = layers.some(layer => layer === master && safeAudio(videoGain(layer.part.clip), layer.url));
  const sharedGain = canMix ? audioWindow.sharedGain : 0;
  const needsGain = highGain || audioWindow.items.some(track => track.start <= audioTime && safeAudio(track.gain, track.url));

  const limits = [
    overlap && !blend && '转场预览暂受限，导出保留转场',
    playing && !clockReady && !masterFailed && '正在缓冲片段',
    needsGain && audioLimited && '音量预览最高 100%，导出保留设定音量',
    playbackLimited && '部分素材暂无法播放，请重试',
  ].filter(Boolean);
  return <div className="ve-preview" style={{ aspectRatio: `${width} / ${height}`, '--ve-preview-ratio': width / height }}>
    {!master || (!master.url && !blank(master.part)) ? <div className="ve-preview-empty">
      <span>▶</span><strong>{master ? '素材当前离线' : '预览监视器'}</strong>
      <small>{master ? '重新导入同名文件即可恢复' : '导入素材并添加到时间线后开始剪辑'}</small>
    </div> : null}
    {layers.map(layer => {
      const { part, slot, url, time } = layer;
      const framing = clipFraming(part.clip);
      const visible = blend ? layer === current || layer === outgoing : layer === master;
      const opacity = blend && layer === current ? incomingOpacity : 1;
      const level = blend ? (layer === current ? progress : 1 - progress) : Number(layer === master);
      const key = `${part.clip.id}:${url}`;
      return <React.Fragment key={key + (reload?.key === key ? ':' + reload.count : '')}>
        {solidOpacity > 0 && layer === current && <div className="ve-preview-transition-solid" style={{
          background: transition === 'flash' ? '#fff' : '#000', opacity: solidOpacity,
        }} />}
        {blank(part) ? <div className="ve-preview-blank" aria-label={visible ? '留白黑场' : undefined}
          style={{ visibility: visible ? 'visible' : 'hidden', opacity }} />
          : url && <PreviewMedia {...{ url, index: slot, mediaRef, context, time, onLimited, onPlaybackEvent }} onChange={refresh}
            primary={master === layer} playing={playing && (layer === master || (layer === current && !!outgoing))}
            speed={clamp(part.clip.speed || 1, 0.25, 4)} gain={videoGain(part.clip) * level + (layer === master ? sharedGain : 0)}
            style={{ objectFit: framing.fit, objectPosition: `${framing.x * 100}% ${framing.y * 100}%`,
              visibility: visible ? 'visible' : 'hidden', opacity }} />}
      </React.Fragment>;
    })}
    {audioWindow.items.map(track => <AudioPreviewMedia key={track.key} audio audioTrack={track} url={track.url}
      gain={track.gain} {...{ context, onLimited, readAudioClock, registerAudio }} />)}
    {caption && <VideoPreviewCaption text={caption.text} />}
    {!blank(current?.part) && <div className="ve-preview-safe" />}
    {limits.length > 0 && <small className="ve-preview-limits" role="status">{limits.join('；')}</small>}
    {masterFailed && <div className="ve-preview-retry">
      <p role="status">当前片段加载失败，播放已停止</p>
      <button type="button" onClick={() => {
        setPlaybackLimited(false);
        setReload(previous => ({ key: masterKey, count: (previous?.count || 0) + 1 }));
      }}>重新加载片段</button>
    </div>}
  </div>;
});
