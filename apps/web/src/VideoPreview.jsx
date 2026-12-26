import React from 'react';
import { clamp, clipFraming, clipSourceTime, normalizeTransition, timelineItemIndex, videoGain } from '../../server/lib/editor_shared/videoTimeline.mjs';

const blank = item => item?.clip.kind === 'blank';

function PreviewMedia({ audio, url, index, mediaRef, context, time, speed = 1, gain, playing, primary, style, onChange, onLimited }) {
  const element = React.useRef(null);
  const aligned = React.useRef(null);
  const graph = React.useRef(null);
  const [native, setNative] = React.useState(false);
  const bind = React.useCallback(node => {
    if (!node) element.current?.pause();
    element.current = node;
    if (!audio) mediaRef(index, node);
  }, [audio, index, mediaRef]);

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
    if (!media) return;
    const level = !native && graph.current?.media === media ? graph.current.level : null;
    if (level) level.gain.value = gain;
    if (native && playing && gain > 1) onLimited('gain');
    media.volume = level ? 1 : Math.min(gain, 1);
    media.muted = gain === 0;
    if (!playing) media.pause();
    if (!media.readyState) return;
    media.playbackRate = speed;
    if (aligned.current !== media || Math.abs(media.currentTime - time) > (playing ? (primary ? 0.22 : 0.12) : 0.025)) {
      aligned.current = media;
      const position = Math.min(time, media.duration || time);
      if (Math.abs(media.currentTime - position) > 0.001) media.currentTime = position;
    }
    if (playing && media.paused) media.play().catch(error => {
      if (error.name !== 'AbortError' && media === element.current) onLimited(primary ? 'master' : 'playback');
    });
  }, [gain, native, onLimited, playing, primary, speed, time]);
  React.useLayoutEffect(sync, [sync, context]);

  const notify = () => {
    sync();
    onChange();
  };
  const mediaProps = {
    ref: bind, crossOrigin: native ? undefined : 'anonymous',
    src: url, preload: 'auto', onLoadedMetadata: notify, onLoadedData: onChange,
    onCanPlay: onChange, onSeeked: onChange, onWaiting: onChange,
    onError: () => {
      if (!native) setNative(true);
      else onLimited(primary ? 'master' : 'playback');
      onChange();
    },
  };
  // A failed CORS load retries on a fresh native element. Never bind an opaque
  // response to Web Audio, which would replace its sound with silence.
  const key = native ? 'native' : 'cors';
  return audio
    ? <audio key={key} {...mediaProps} data-preview-audio="" />
    : <video key={key} {...mediaProps} playsInline style={style} data-preview-video="" />;
}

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
  const [, refresh] = React.useReducer(count => count + 1, 0);
  const reduced = navigator.connection?.saveData === true || navigator.hardwareConcurrency === 1 || navigator.hardwareConcurrency === 2;
  const byId = React.useMemo(() => new Map(sources.map(source => [source.id, source])), [sources]);
  const { current, overlap, layers } = getPreviewFrame(offsets, byId, playhead, reduced, playing);
  const outgoing = overlap && !reduced && layers[0] !== current ? layers[0] : null;
  const master = outgoing && (blank(outgoing.part) || outgoing.url) ? outgoing : current;
  const frameAvailable = layer => {
    const video = media.current.get(layer.slot);
    return blank(layer.part) || (!!video && video.readyState >= 2 && !video.seeking && Math.abs(video.currentTime - layer.time) < 0.17);
  };
  const blend = Boolean(outgoing && frameAvailable(outgoing) && frameAvailable(current));
  const progress = blend ? clamp((playhead - current.part.start) / current.part.overlap, 0, 1) : 0;
  const transition = normalizeTransition(current?.part.clip.transition);
  const solid = blend && transition !== 'dissolve';
  const incomingOpacity = solid ? Math.max(0, 2 * progress - 1) : progress;
  const mediaRef = React.useCallback((index, node) => {
    if (node) media.current.set(index, node);
    else media.current.delete(index);
  }, []);
  const active = React.useRef(null);
  active.current = { master, playhead, overlap };

  React.useImperativeHandle(ref, () => ({
    activateAudio() {
      setPlaybackLimited(false);
      setAudioLimited(false);
      try {
        const Audio = window.AudioContext || window.webkitAudioContext;
        if (!Audio) return setAudioLimited(true);
        const audio = contextRef.current ||= new Audio();
        audio.resume().then(() => {
          if (contextRef.current !== audio) return;
          if (audio.state === 'running') setContext(audio);
          else setAudioLimited(true);
        }, () => setAudioLimited(true));
      } catch { setAudioLimited(true); }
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
    let frame;
    let previous = performance.now();
    let published = previous;
    let blankTime = active.current.playhead;
    let lastSlot;
    const tick = now => {
      const state = active.current;
      const { master, playhead } = state;
      if (!master || (!master.url && !blank(master.part))) { onStop(false); return; }
      const { part, slot } = master;
      if (slot !== lastSlot || Math.abs(blankTime - playhead) > 0.18) blankTime = playhead;
      lastSlot = slot;
      const elapsed = clamp((now - previous) / 1000, 0, 0.1);
      previous = now;
      const video = media.current.get(slot);
      const speed = clamp(part.clip.speed || 1, 0.25, 4);
      let time = playhead;
      if (blank(part)) time = blankTime += elapsed;
      else if (video?.ended) time = part.end;
      else if (video?.readyState && !video.paused && !video.seeking) {
        time = part.start + (video.currentTime - Number(part.clip.inPoint ?? part.clip.start ?? 0)) / speed;
      }
      const end = time >= part.end - 0.001;
      if (end || (now - published >= (state.overlap ? 32 : 66) && time > playhead + 0.001)) {
        published = now;
        onTime(end ? part.end : time);
      }
      if (end && part.end >= duration - 0.001) { onStop(false); return; }
      frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [duration, onStop, onTime, playing]);

  const onLimited = React.useCallback(reason => {
    if (reason === 'gain') setAudioLimited(true);
    else {
      setPlaybackLimited(true);
      if (reason === 'master') onStop(false);
    }
  }, [onStop]);
  const safeAudio = (gain, url) => playing && gain > 1 && !!url;
  const highGain = layers.some(layer => layer === master && safeAudio(videoGain(layer.part.clip), layer.url));
  const previewAudio = playing ? audioClips.filter(clip => {
    const start = Number(clip.timelineStart) || 0;
    return playhead >= start && playhead < start + Number(clip.outPoint) - Number(clip.inPoint);
  }) : [];
  const needsGain = highGain || previewAudio.some(clip => safeAudio(videoGain(clip, 0.35), byId.get(clip.sourceId)?.url));

  const limits = [
    overlap && !blend && '转场预览暂受限，导出保留转场',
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
      return <React.Fragment key={`${part.clip.id}:${url}`}>
        {solid && layer === current && <div className="ve-preview-transition-solid" style={{
          background: transition === 'flash' ? '#fff' : '#000', opacity: Math.min(1, 2 * progress),
        }} />}
        {blank(part) ? <div className="ve-preview-blank" aria-label={visible ? '留白黑场' : undefined}
          style={{ visibility: visible ? 'visible' : 'hidden', opacity }} />
          : url && <PreviewMedia {...{ url, index: slot, mediaRef, context, time, onLimited }} onChange={refresh}
            primary={master === layer} playing={playing && (layer === master || (layer === current && !!outgoing))}
            speed={clamp(part.clip.speed || 1, 0.25, 4)} gain={videoGain(part.clip) * level}
            style={{ objectFit: framing.fit, objectPosition: `${framing.x * 100}% ${framing.y * 100}%`,
              visibility: visible ? 'visible' : 'hidden', opacity }} />}
      </React.Fragment>;
    })}
    {previewAudio.map((clip, index) => {
      const url = byId.get(clip.sourceId)?.url;
      const time = (Number(clip.inPoint) || 0) + playhead - (Number(clip.timelineStart) || 0);
      return url && <PreviewMedia key={`${clip.id || index}:${url}`} audio {...{ url, context, time, onLimited }}
        playing gain={videoGain(clip, 0.35)} onChange={refresh} />;
    })}
    {caption && <div className="ve-preview-caption">{caption.text}</div>}
    {!blank(current?.part) && <div className="ve-preview-safe" />}
    {limits.length > 0 && <small className="ve-preview-limits" role="status">{limits.join('；')}</small>}
  </div>;
});
