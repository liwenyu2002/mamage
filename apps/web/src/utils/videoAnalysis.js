import { getVideoTranscript } from '../../../server/lib/editor_shared/videoEvidence.mjs';
import { formatVideoSemanticTime } from './videoTime';

export function transcriptStatus(transcript) {
  const duration = formatVideoSemanticTime(transcript.coverage?.duration || transcript.coverage?.end);
  if (transcript.coverage?.truncated) return '转写达到保存上限，以下为已保留内容';
  switch (transcript.status) {
    case 'done': return '已完成转写';
    case 'partial': return transcript.segments?.length ? `已转写前 ${duration}` : `前 ${duration} 未检测到可转写语音`;
    case 'no-speech': return transcript.coverage?.complete === false ? `前 ${duration} 未检测到可转写语音` : '未检测到可转写语音';
    case 'failed': return '声音转写失败';
    case 'unavailable':
      return transcript.reason === 'no-audio' || transcript.error === 'source has no audio stream'
        ? '该视频没有音轨' : '暂时无法转写声音';
    case 'disabled': return '未启用声音转写';
    default: return '声音转写准备中';
  }
}

export function visualAnalysisStatus(analysis) {
  if (['done', 'partial', 'technical'].includes(analysis?.semanticStatus)) return analysis.semanticStatus;
  const coverage = analysis?.coverage;
  if (coverage?.segmentCount > 0 && Number.isInteger(coverage.visualSegments)) {
    if (!coverage.visualSegments) return 'technical';
    return coverage.visualSegments === coverage.segmentCount ? 'done' : 'partial';
  }
  return 'unknown';
}

export function videoAnalysisLabel(analysis) {
  const status = visualAnalysisStatus(analysis);
  const coverage = analysis.coverage || {};
  let visual = '旧版分析';
  if (status === 'technical') visual = '仅完成技术分段';
  if (status === 'partial' || status === 'done') {
    visual = coverage.segmentCount && Number.isInteger(coverage.visualSegments)
      ? '画面识别 ' + coverage.visualSegments + '/' + coverage.segmentCount + ' 段'
      : status === 'done' ? '画面识别已完成' : '画面识别部分完成';
  }
  const transcript = getVideoTranscript(analysis);
  return transcript?.status ? visual + ' · ' + transcriptStatus(transcript) : visual;
}
