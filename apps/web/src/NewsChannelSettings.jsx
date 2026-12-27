import React from 'react';
import { IconChevronRight } from './ui/icons';
import GlassSelect from './ui/GlassSelect';
import { CHANNELS } from './utils/mediaPlatforms';
import { NOTE_MODES, changeNoteMode, resolveAssignment } from './utils/newsAssignment';

const lengths = ['40-180', '80-140', '100-500', '300-500', '300-900', '400-900', '500-800', '500-1000', '800-1200', '800-1800', '1200-1800'];

const Length = React.memo(function Length({ channel, value, label, onChange }) {
  const options = [...new Set([...lengths, value])].map(value => ({ value, label: `${value} 字` }));
  return <GlassSelect label={label} value={value} options={options}
    onChange={targetWords => onChange(channel, { targetWords, targetWordsEdited: true })} />;
});

export default function NewsChannelSettings({ fixed, channels, setChannels, form, setForm, overrides, setOverrides, children }) {
  const [main = 'press_release', ...others] = channels;
  const primary = resolveAssignment(main, form);
  const setPrimary = key => {
    if (key === main) return;
    setOverrides(previous => {
      const updated = { ...previous, [main]: primary };
      delete updated[key];
      return updated;
    });
    setForm(previous => ({ ...previous, ...resolveAssignment(key, overrides[key]) }));
    setChannels([key, ...others.filter(other => other !== key)]);
  };
  const change = React.useCallback((_, patch) => setForm(previous => ({ ...previous, ...patch })), [setForm]);
  return <details className="news-source-fields news-writing-settings">
    <summary><IconChevronRight />写作设置 <span>
      {CHANNELS.find(channel => channel.key === main)?.name} · {primary.targetWords} 字{others.length ? ` · 另 ${others.length} 个平台` : ''}
    </span></summary>
    <div className="news-settings-grid">
      {!fixed && <GlassSelect label="主要渠道" value={main} options={CHANNELS.map(channel => ({ value: channel.key, label: channel.name }))}
        onChange={setPrimary} />}
      <Length channel={main} value={primary.targetWords} label="篇幅" onChange={change} />
    </div>
    {children}
  </details>;
}

export function NewsOutputChannels({ channels, setChannels, overrides, setOverrides, unavailable }) {
  const [main = 'press_release', ...others] = channels;
  const mainName = CHANNELS.find(channel => channel.key === main)?.name;
  const summary = React.useRef(null);
  const resetTargets = () => {
    setChannels([main]);
    summary.current?.focus();
  };
  const toggle = key => setChannels(previous => previous.includes(key)
    ? previous.filter(channel => channel !== key) : [...previous, key]);
  const change = React.useCallback((key, patch) => {
    setOverrides(previous => ({ ...previous, [key]: { ...previous[key], ...patch } }));
  }, [setOverrides]);
  return <div className="news-output-channels">
    <details className="news-additional-channels">
      <summary ref={summary}>同时生成其他平台</summary>
      <div className="news-channel-checks">
        <label><input type="checkbox" checked disabled />{mainName}（主平台）{unavailable(main) && '（未启用）'}</label>
        {CHANNELS.filter(channel => channel.key !== main).map(({ key, name }) =>
          <label key={key}><input type="checkbox" checked={others.includes(key)}
            disabled={unavailable(key) && !others.includes(key)} onChange={() => toggle(key)} />
            {name}{unavailable(key) && '（未启用）'}</label>)}
      </div>
      {others.map(key => {
        const channel = CHANNELS.find(item => item.key === key);
        if (!channel) return null;
        const settings = resolveAssignment(key, overrides[key]);
        return <div key={key} className="news-channel-length">
          <Length channel={key} label={channel.label + '篇幅'} value={settings.targetWords} onChange={change} />
          {key === 'xiaohongshu' && <GlassSelect label="笔记写法" value={settings.noteMode} options={NOTE_MODES}
            onChange={mode => change(key, changeNoteMode(settings, mode))} />}
        </div>;
      })}
    </details>
    {others.length > 0 && <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 8 }}>
      <p role="status">本次出稿 · {channels.map(key => CHANNELS.find(item => item.key === key)?.name).join('、')} · 共 {channels.length} 份</p>
      <button type="button" className="mamage-button" onClick={resetTargets} title={`仅生成${mainName}`}>只出主稿</button>
    </div>}
  </div>;
}
