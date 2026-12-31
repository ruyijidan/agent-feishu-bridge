const STATUS_META = {
  running: { template: 'blue', badge: '🔵 执行中' },
  completed: { template: 'green', badge: '✅ 已完成' },
  failed: { template: 'red', badge: '❌ 执行失败' },
  interrupted: { template: 'orange', badge: '⏹ 已中断' },
  attention: { template: 'yellow', badge: '⚠️ 等待确认' },
};

export const MAX_CARD_BODY_BYTES = 7000;
export const MAX_SUMMARY_CHARS = 60;

const MCP_PREFIX_RE = /^(?:🔧\uFE0F?)\s*/u;

export function parseTopicLabel(rawLabel) {
  const raw = String(rawLabel || '').replace(/\s+/g, ' ').trim();
  if (!raw) return { cleanLabel: '原有任务', hasMcpPrefix: false };
  const hasMcpPrefix = MCP_PREFIX_RE.test(raw);
  const stripped = hasMcpPrefix ? raw.replace(MCP_PREFIX_RE, '').trim() : raw;
  return {
    cleanLabel: stripped || '原有任务',
    hasMcpPrefix,
  };
}

export function isTemporaryTopicTitle(rawLabel) {
  const { cleanLabel } = parseTopicLabel(rawLabel);
  if (!cleanLabel || cleanLabel === '原有任务') return true;
  if (cleanLabel.startsWith('请按需使用 ') && cleanLabel.includes('的工具处理以下请求')) return true;
  if (/^@[A-Za-z0-9_.-]+\s+/.test(cleanLabel)) return true;
  if (/^\/(?:goal|gnew|resume|model|server)\b/i.test(cleanLabel)) return true;
  if ((cleanLabel.endsWith('…') || cleanLabel.endsWith('...')) && cleanLabel.length >= 28) return true;
  if (cleanLabel.length >= 42) return true;
  return false;
}

export function sanitizeTopicTitle(rawLabel, maxChars = 28) {
  const { cleanLabel, hasMcpPrefix } = parseTopicLabel(rawLabel);
  if (!isTemporaryTopicTitle(rawLabel)) {
    return hasMcpPrefix ? `🔧 ${cleanLabel}` : cleanLabel;
  }
  let s = cleanLabel;
  s = s.replace(/^请按需使用\s+[^\s]+\s+的工具处理以下请求[：:]?\s*/i, '');
  s = s.replace(/^@[A-Za-z0-9_.-]+\s+/g, '');
  s = s.replace(/^\/(?:goal|gnew|resume)\b(?:\s+--[a-z-]+(?:\s+(?:"[^"]*"|'[^']*'|\S+))?)*\s*/i, '');
  s = s.replace(/[`*_#]+/g, '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(s || '新任务');
  const clipped = chars.length > maxChars ? chars.slice(0, maxChars).join('').trimEnd() : chars.join('');
  return hasMcpPrefix ? `🔧 ${clipped}` : clipped;
}

export function formatElapsed(ms) {
  const sec = Math.max(1, Math.round((Number(ms) || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return remSec ? `${min}m${remSec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hr}h${String(remMin).padStart(2, '0')}m`;
}

export function normalizeFeishuMarkdown(text) {
  let out = String(text || '');
  // Feishu strips non-http(s) links like [file.mp4](file:///abs/path), hiding the actual path.
  // Expand file:// markdown links into explicit inline-code paths so full paths stay visible & copyable.
  out = out.replace(/\[([^\]]+)\]\(file:\/\/([^)\s]+)\)/g, (_, rawLabel, rawTarget) => {
    const label = String(rawLabel || '').trim();
    let target = String(rawTarget || '').trim();
    try {
      target = decodeURIComponent(target);
    } catch {}
    const pathWithoutHash = target.split('#')[0];
    const base = pathWithoutHash.split('/').filter(Boolean).pop() || '';
    if (!label || label === base || label === target || label === pathWithoutHash) {
      return `\`${target}\``;
    }
    return `${label}（\`${target}\`）`;
  });
  return out;
}

export function summarizeCardBody(sanitizedBody, maxChars = MAX_SUMMARY_CHARS) {
  let s = normalizeFeishuMarkdown(String(sanitizedBody || ''));
  if (!s.trim()) return '';
  s = s.replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi, ' ');
  s = s.replace(/<\/?[a-zA-Z][^>\n]*>/g, ' ');
  s = s.replace(/```[^\n`]*\n?/g, ' ').replace(/```/g, ' ');
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  s = s.replace(/^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/gm, ' ');
  s = s.replace(/^\s*(?:-{3,}|_{3,}|\*{3,})\s*$/gm, ' ');
  s = s.replace(/^\s*#{1,6}\s+/gm, ' ');
  s = s.replace(/(?:^|\s)#{1,6}(?=\s|$)/g, ' ');
  s = s.replace(/^\s*>\s?/gm, ' ');
  s = s.replace(/^\s*(?:[*+-]|\d+\.)\s+(?:\[[ xX]\]\s+)?/gm, ' ');
  s = s.replace(/\|/g, ' ');
  s = s.replace(/(\*\*|__|~~|`+)/g, '');
  s = s.replace(/(^|[\s(（【「『"'])\*(?=\S)|(?<=\S)\*(?=[\s)）】」』"',.，。!！?？:：;；]|$)/g, '$1');
  s = s.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const chars = Array.from(s);
  if (chars.length > maxChars) {
    return chars.slice(0, maxChars).join('').trimEnd() + '…';
  }
  return s;
}

export function truncateUtf8Bytes(text, maxBytes = MAX_CARD_BODY_BYTES, suffix = '\n\n…（内容较长，完整内容见下方消息）') {
  const raw = String(text || '');
  if (Buffer.byteLength(raw) <= maxBytes) return { text: raw, truncated: false };
  const suffixBytes = Buffer.byteLength(suffix);
  const budget = Math.max(64, maxBytes - suffixBytes);
  let out = '';
  let bytes = 0;
  for (const ch of raw) {
    const size = Buffer.byteLength(ch);
    if (bytes + size > budget) break;
    out += ch;
    bytes += size;
  }
  return { text: out.trimEnd() + suffix, truncated: true };
}

const SAFE_MENTION_ID = /^(?:ou_[A-Za-z0-9_-]+|all)$/;

export function buildTaskCard({
  label,
  sessionId = 'default',
  status = 'running',
  body = '',
  elapsedMs = 0,
  tools = 0,
  promptPreview = '',
  note = '',
  mentionOpenId = '',
  topicMode = false,
  maxBodyBytes = MAX_CARD_BODY_BYTES,
}) {
  const meta = STATUS_META[status] || STATUS_META.running;
  const sid = sessionId || 'default';
  const parsedTopic = parseTopicLabel(label);
  const title = topicMode
    ? parsedTopic.cleanLabel
    : `【${label || '原有任务'} · ${sid}】`;

  const statsParts = [`**${meta.badge}**`];
  if (elapsedMs > 0) statsParts.push(`耗时 ${formatElapsed(elapsedMs)}`);
  if (tools > 0) statsParts.push(`工具操作 ${tools} 次`);
  const safeMention = status !== 'running' && SAFE_MENTION_ID.test(String(mentionOpenId || '')) ? String(mentionOpenId) : '';
  if (safeMention) statsParts.push(`<at id="${safeMention}"></at>`);

  const elements = [
    {
      tag: 'markdown',
      content: statsParts.join(' · '),
    },
  ];

  const preview = String(promptPreview || '').replace(/\s+/g, ' ').trim();
  if (preview) {
    const shortPreview = preview.length > 90 ? preview.slice(0, 90) + '…' : preview;
    elements.push({
      tag: 'markdown',
      content: `> ${shortPreview}`,
    });
  }

  const normalizedBody = normalizeFeishuMarkdown(String(body || '').trim());
  const summaryContent = summarizeCardBody(normalizedBody, MAX_SUMMARY_CHARS);
  let truncated = false;
  if (normalizedBody) {
    const res = truncateUtf8Bytes(normalizedBody, maxBodyBytes);
    truncated = res.truncated;
    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'markdown',
      content: res.text,
    });
  }

  const defaultNote =
    status === 'running'
      ? (topicMode
          ? '进度原地刷新，不重复弹窗 · 在本话题发「停止」可中断'
          : `进度原地刷新，不重复弹窗 · 发送「停止 ${sid}」可中断 · 引用本卡片可续聊`)
      : status === 'attention'
        ? '需要你的回复才能继续 · 请按上方格式回复'
        : (topicMode
            ? '直接在本话题回复即可续聊'
            : '引用本卡片即可直接续聊此会话（无需手写前缀）');

  const baseNote = String(note || defaultNote);
  let rawFooter = baseNote;
  if (topicMode) {
    const topicMeta = parsedTopic.hasMcpPrefix ? `🔧 ${sid}` : `#${sid}`;
    rawFooter = baseNote ? `${topicMeta} · ${baseNote}` : topicMeta;
  }
  const footerText = rawFooter.replace(/[<>]/g, '');
  elements.push({
    tag: 'markdown',
    text_size: 'notation',
    content: `<font color="grey">${footerText}</font>`,
  });

  const cardConfig = { wide_screen_mode: true, update_multi: true };
  if (summaryContent) {
    cardConfig.summary = { content: summaryContent };
  }

  return {
    card: {
      schema: '2.0',
      config: cardConfig,
      header: {
        template: meta.template,
        title: { tag: 'plain_text', content: title },
      },
      body: {
        elements,
      },
    },
    truncated,
  };
}

export function buildTopicRootPost({
  label,
  sessionId = 'default',
  promptPreview = '',
  modelLabel = '',
}) {
  const sid = sessionId || 'default';
  const { cleanLabel, hasMcpPrefix } = parseTopicLabel(label);
  const content = [];
  const cleanPrompt = summarizeCardBody(promptPreview, 90);
  if (cleanPrompt) {
    content.push([{ tag: 'text', text: `提问：${cleanPrompt}` }]);
  }
  const metaParts = [hasMcpPrefix ? `🔧 ${sid}` : `#${sid}`];
  const cleanModel = String(modelLabel || '').replace(/\s+/g, ' ').trim();
  if (cleanModel) metaParts.push(`模型：${cleanModel}`);
  metaParts.push('来自网页/App · 点进本话题回复即可续聊');
  content.push([{ tag: 'text', text: metaParts.join(' · ') }]);
  return {
    zh_cn: {
      title: cleanLabel,
      content,
    },
  };
}

export function extractCardHeaderTitle(rawBodyContent) {
  if (!rawBodyContent) return null;
  let parsed;
  try {
    parsed = typeof rawBodyContent === 'string' ? JSON.parse(rawBodyContent) : rawBodyContent;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  if (typeof parsed.title === 'string' && parsed.title.trim()) return parsed.title.trim();
  const headerTitle = parsed.header?.title?.content;
  if (typeof headerTitle === 'string' && headerTitle.trim()) return headerTitle.trim();
  return null;
}

export function extractPostTitle(rawBodyContent) {
  if (!rawBodyContent) return null;
  let parsed;
  try {
    parsed = typeof rawBodyContent === 'string' ? JSON.parse(rawBodyContent) : rawBodyContent;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  if (typeof parsed.title === 'string' && parsed.title.trim()) return parsed.title.trim();
  for (const localeVal of Object.values(parsed)) {
    if (localeVal && typeof localeVal === 'object' && !Array.isArray(localeVal)) {
      if (typeof localeVal.title === 'string' && localeVal.title.trim()) {
        return localeVal.title.trim();
      }
    }
  }
  return null;
}
