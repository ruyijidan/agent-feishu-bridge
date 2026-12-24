const STATUS_META = {
  running: { template: 'blue', badge: '🔵 执行中' },
  completed: { template: 'green', badge: '✅ 已完成' },
  failed: { template: 'red', badge: '❌ 执行失败' },
  interrupted: { template: 'orange', badge: '⏹ 已中断' },
  attention: { template: 'yellow', badge: '⚠️ 等待确认' },
};

export const MAX_CARD_BODY_BYTES = 7000;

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

export function buildTaskCard({
  label,
  sessionId = 'default',
  status = 'running',
  body = '',
  elapsedMs = 0,
  tools = 0,
  promptPreview = '',
  note = '',
  maxBodyBytes = MAX_CARD_BODY_BYTES,
}) {
  const meta = STATUS_META[status] || STATUS_META.running;
  const title = `【${label || '原有任务'} · ${sessionId || 'default'}】`;

  const statsParts = [`**${meta.badge}**`];
  if (elapsedMs > 0) statsParts.push(`耗时 ${formatElapsed(elapsedMs)}`);
  if (tools > 0) statsParts.push(`工具操作 ${tools} 次`);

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

  const trimmedBody = String(body || '').trim();
  let truncated = false;
  if (trimmedBody) {
    const res = truncateUtf8Bytes(trimmedBody, maxBodyBytes);
    truncated = res.truncated;
    elements.push({ tag: 'hr' });
    elements.push({
      tag: 'markdown',
      content: res.text,
    });
  }

  const defaultNote =
    status === 'running'
      ? `进度原地刷新，不重复弹窗 · 发送「停止 ${sessionId || 'default'}」可中断 · 引用本卡片可续聊`
      : status === 'attention'
        ? '需要你的回复才能继续 · 请按上方格式回复'
        : '引用本卡片即可直接续聊此会话（无需手写前缀）';

  elements.push({
    tag: 'note',
    elements: [
      {
        tag: 'plain_text',
        content: note || defaultNote,
      },
    ],
  });

  return {
    card: {
      config: { wide_screen_mode: true, update_multi: true },
      header: {
        template: meta.template,
        title: { tag: 'plain_text', content: title },
      },
      elements,
    },
    truncated,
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
