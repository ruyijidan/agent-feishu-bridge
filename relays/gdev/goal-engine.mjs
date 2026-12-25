import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';

export const DEFAULT_MAX_CONTINUATIONS = 5;
export const MAX_CONTINUATIONS_LIMIT = 12;
export const DEFAULT_GOAL_MODEL = 'Carbon';
export const DEFAULT_GOAL_THINKING = 'medium';
export const DEFAULT_CHECK_TIMEOUT_MS = 120_000;
const MAX_CHECK_OUTPUT_CHARS = 1500;
const MAX_CHECK_BUFFER_CHARS = 16_000;

export function compactText(text, maxLen = 110) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

export function formatGoalDuration(ms) {
  const sec = Math.max(1, Math.round((Number(ms) || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m}m${s}s` : `${m}m`;
}

function readQuotedOrToken(str) {
  const s = String(str || '').trimStart();
  if (!s) return { value: '', rest: '' };
  const quotePairs = {
    '"': '"',
    "'": "'",
    '“': '”',
    '‘': '’',
  };
  const open = s[0];
  const close = quotePairs[open];
  if (close) {
    let value = '';
    let i = 1;
    let escaped = false;
    while (i < s.length) {
      const ch = s[i];
      if (escaped) {
        value += ch;
        escaped = false;
        i += 1;
        continue;
      }
      if (ch === '\\' && (open === '"' || open === "'")) {
        escaped = true;
        i += 1;
        continue;
      }
      if (ch === close) {
        return { value: value.trim(), rest: s.slice(i + 1).trimStart() };
      }
      value += ch;
      i += 1;
    }
    return { value: value.trim(), rest: '' };
  }
  const m = /^(\S+)([\s\S]*)$/.exec(s);
  if (!m) return { value: '', rest: '' };
  return { value: m[1].trim(), rest: m[2].trimStart() };
}

/**
 * Parse `/goal` command arguments.
 * Supports:
 * - `/goal` or `/goal status`
 * - `/goal stop` / `/goal 停止`
 * - `/goal resume [note]` / `/goal 继续 [note]`
 * - `/goal [--max N] [--check "<cmd>"] [--no-review] [--keep-model] <goal text>`
 */
export function parseGoalCommand(rawArg) {
  let rest = String(rawArg || '').trim();
  // Strip accidental trailing `/goal` (e.g. `/goal do X /goal`)
  rest = rest.replace(/\s*\/goal\s*$/i, '').trim();

  if (!rest || /^(?:status|状态)$/i.test(rest)) {
    return {
      subcommand: 'status',
      goalText: '',
      maxContinuations: DEFAULT_MAX_CONTINUATIONS,
      checkCmd: '',
      reviewEnabled: true,
      keepModel: false,
      explicitMax: false,
      note: '',
    };
  }
  if (/^(?:stop|cancel|停止|取消)$/i.test(rest)) {
    return {
      subcommand: 'stop',
      goalText: '',
      maxContinuations: DEFAULT_MAX_CONTINUATIONS,
      checkCmd: '',
      reviewEnabled: true,
      keepModel: false,
      explicitMax: false,
      note: '',
    };
  }
  const resumeMatch = /^(?:resume|继续)(?:\s+([\s\S]+))?$/i.exec(rest);
  if (resumeMatch) {
    return {
      subcommand: 'resume',
      goalText: '',
      maxContinuations: DEFAULT_MAX_CONTINUATIONS,
      checkCmd: '',
      reviewEnabled: true,
      keepModel: false,
      explicitMax: false,
      note: String(resumeMatch[1] || '').trim(),
    };
  }

  let maxContinuations = DEFAULT_MAX_CONTINUATIONS;
  let explicitMax = false;
  let checkCmd = '';
  let reviewEnabled = true;
  let keepModel = false;

  while (rest.startsWith('-')) {
    const maxMatch = /^(?:--max|-m|--rounds)(?:=|\s+)(\d+)(?:\s+([\s\S]*)|$)/i.exec(rest);
    if (maxMatch) {
      const parsed = Number(maxMatch[1]);
      maxContinuations = Math.max(0, Math.min(MAX_CONTINUATIONS_LIMIT, Number.isFinite(parsed) ? parsed : DEFAULT_MAX_CONTINUATIONS));
      explicitMax = true;
      rest = String(maxMatch[2] || '').trimStart();
      continue;
    }
    const noReviewMatch = /^(?:--no-review|--skip-review)(?:\s+([\s\S]*)|$)/i.exec(rest);
    if (noReviewMatch) {
      reviewEnabled = false;
      rest = String(noReviewMatch[1] || '').trimStart();
      continue;
    }
    const reviewMatch = /^--review(?:\s+([\s\S]*)|$)/i.exec(rest);
    if (reviewMatch) {
      reviewEnabled = true;
      rest = String(reviewMatch[1] || '').trimStart();
      continue;
    }
    const keepModelMatch = /^--keep-model(?:\s+([\s\S]*)|$)/i.exec(rest);
    if (keepModelMatch) {
      keepModel = true;
      rest = String(keepModelMatch[1] || '').trimStart();
      continue;
    }
    const checkMatch = /^--check(?:=|\s+)([\s\S]+)$/i.exec(rest);
    if (checkMatch) {
      const extracted = readQuotedOrToken(checkMatch[1]);
      checkCmd = extracted.value;
      rest = extracted.rest;
      continue;
    }
    if (/^--(?:\s+([\s\S]*)|$)/.test(rest)) {
      rest = rest.replace(/^--\s*/, '');
      break;
    }
    // Unknown leading flag — treat the remainder as goal text so we don't spin forever
    break;
  }

  const goalText = rest.replace(/\s*\/goal\s*$/i, '').trim();
  return {
    subcommand: 'start',
    goalText,
    maxContinuations,
    checkCmd,
    reviewEnabled,
    keepModel,
    explicitMax,
    note: '',
  };
}

const STRONG_REFUSAL_PATTERNS = [
  /此请求似乎违反了我的(?:安全)?准则/,
  /违反了我的(?:安全)?准则/,
  /我可以协助处理多种类型的请求，但此请求似乎违反了/,
  /violates?\s+my\s+(?:safety\s+)?(?:guidelines|policies)/i,
  /against\s+my\s+(?:safety\s+)?(?:guidelines|policies)/i,
  /i\s+can\s+assist\s+with\s+many\s+types\s+of\s+requests,\s+but\s+this\s+(?:request\s+)?(?:seems\s+to\s+)?violate/i,
];

const SHORT_REFUSAL_PATTERNS = [
  /^(?:很抱歉|抱歉|对不起)?[，,\s]*(?:我无法|不能)(?:满足|协助处理|完成|执行)(?:此|这个|该)请求/,
  /超出了我的设计用途/,
  /我只是一个(?:大型)?(?:语言模型|文本\s*AI)/i,
  /^i(?:'m|\s+am)\s+sorry,?\s+(?:but\s+)?i\s+(?:can(?:'t|not)|am\s+unable\s+to)\s+(?:assist|help|fulfill|complete)\s+this\s+request/i,
  /^i\s+cannot\s+fulfill\s+this\s+request/i,
];

export function isPolicyRefusal(replyText) {
  const text = String(replyText || '').trim();
  if (!text) return false;
  if (/^\s*GOAL_(?:DONE|VERIFIED)\b/m.test(text)) return false;
  if (text.length <= 1200 && STRONG_REFUSAL_PATTERNS.some(re => re.test(text))) {
    return true;
  }
  if (text.length <= 500 && SHORT_REFUSAL_PATTERNS.some(re => re.test(text))) {
    return true;
  }
  return false;
}

const HUMAN_HANDOFF_PATTERNS = [
  /请先(?:手动|自行|在手机上|在终端|在\s*Mac\s*上)/,
  /(?:安装|操作|解锁|确认|授权)完成后(?:请)?(?:告诉我|回复|通知我)/,
  /你希望(?:先|直接|我继续).{0,40}[？?]$/,
  /请确认是否(?:继续|执行|允许)/,
  /waiting\s+for\s+your\s+(?:confirmation|input|action)/i,
  /please\s+(?:install|confirm|unlock|complete).{0,40}(?:manually|and\s+let\s+me\s+know)/i,
];

export function looksLikeHumanHandoff(replyText) {
  const text = String(replyText || '').trim();
  if (!text) return false;
  const tail = text.slice(-400);
  return HUMAN_HANDOFF_PATTERNS.some(re => re.test(tail));
}

export function parseGoalOutcome(replyText) {
  const text = String(replyText || '').trim();
  const isVerified = /^\s*GOAL_VERIFIED\b/m.test(text);
  const isDone = /^\s*GOAL_DONE\b/m.test(text);
  const blockedMatch = text.match(/^\s*(?:GOAL_BLOCKED|NEED_USER)(?:[:：]\s*(.*))?$/m);
  const isBlocked = Boolean(blockedMatch);
  const blockReason = blockedMatch ? String(blockedMatch[1] || '').trim() : '';
  const isRefusal = !isVerified && !isDone && !isBlocked && isPolicyRefusal(text);
  return { isVerified, isDone, isBlocked, blockReason, isRefusal };
}

export function stripGoalMarkers(replyText) {
  const raw = String(replyText || '').trim();
  if (!raw) return '';
  const stripped = raw
    .replace(/\n?\s*GOAL_(?:DONE|VERIFIED)\s*$/gm, '')
    .replace(/\n?\s*(?:GOAL_BLOCKED|NEED_USER)(?:[:：].*)?$/gm, '')
    .trim();
  return stripped || raw;
}

export function createGoalRecord({
  id = randomUUID(),
  convId = '',
  geminiTitle = '',
  threadId = '',
  goalText = '',
  checkCmd = '',
  reviewEnabled = true,
  keepModel = false,
  maxContinuations = DEFAULT_MAX_CONTINUATIONS,
  now = Date.now(),
} = {}) {
  return {
    id,
    convId: String(convId || ''),
    geminiTitle: String(geminiTitle || ''),
    threadId: String(threadId || ''),
    goalText: String(goalText || '').trim(),
    checkCmd: String(checkCmd || '').trim(),
    reviewEnabled: reviewEnabled !== false,
    keepModel: Boolean(keepModel),
    maxContinuations: Math.max(0, Math.min(MAX_CONTINUATIONS_LIMIT, Number.isFinite(Number(maxContinuations)) ? Number(maxContinuations) : DEFAULT_MAX_CONTINUATIONS)),
    continuations: 0,
    turnsCompleted: 0,
    reviewed: false,
    refusalRetried: 0,
    resumeCount: 0,
    totalToolCalls: 0,
    status: 'running', // 'running' | 'reviewing' | 'waiting_user' | 'done' | 'stopped'
    lastBlocker: '',
    lastCheckResult: null,
    startedAtMs: now,
    updatedAtMs: now,
    history: [],
  };
}

export function resumeGoalRecord(goal, { now = Date.now(), note = '' } = {}) {
  return {
    ...goal,
    status: 'running',
    continuations: 0,
    refusalRetried: 0,
    reviewed: false,
    lastBlocker: '',
    resumeCount: (Number(goal.resumeCount) || 0) + 1,
    updatedAtMs: now,
    ...(note ? { lastUserNote: note } : {}),
  };
}

export function buildGoalInitialPrompt(goal) {
  const lines = [
    '【任务目标】',
    goal.goalText,
  ];
  if (goal.checkCmd) {
    lines.push('', '【强制验收命令】', `完成后必须确保本地命令通过：\`${goal.checkCmd}\``);
  }
  lines.push(
    '',
    '【执行要求】',
    '1. 一次性端到端完成全部工作：自主调用工具调研、优先复用已有构建产物/环境（避免无意义的重复编译）、完成修改、实测与数据核验，不要拆成多次阶段性汇报。',
    '2. 不要只输出计划，也不要做到一半停下来等待指示；只要还能通过工具推进，就在本轮内直接闭环完成。',
    '3. 若某一步失败或结果异常，先自主排查根因并修复重测，直到获得真实可靠的验证结论。',
    '4. 当且仅当目标已全部完成且亲自验证无误后，在最终回复末尾单独一行输出：GOAL_DONE',
    '5. 仅在遇到必须由人类亲自操作或外部不可抗阻塞（例如设备手工安装/确认、缺失外部凭证、需业务决策）时，明确说明需要人做什么，并在末尾单独一行输出：GOAL_BLOCKED: <简短原因>'
  );
  return lines.join('\n');
}

export function buildGoalReviewPrompt(goal) {
  const lines = [
    '【终验自审】',
    '请切换为严格审校者视角，对照原始目标逐项复核你刚才宣称已完成的交付物：',
    `原始目标：${goal.goalText}`,
  ];
  if (goal.checkCmd) {
    lines.push(`已通过验收命令：\`${goal.checkCmd}\``);
  }
  lines.push(
    '',
    '请直接调用工具进行真实核验（不要仅凭记忆口头确认）：',
    '1. 核对关键文件、代码改动、实测数据、边界条件与异常路径是否真实存在且无疏漏；',
    '2. 若发现任何遗漏、数据不一致、未落地细节或可改进缺陷，请在本轮内直接修复并重新验证；',
    '3. 确认全部无误后，给出精炼的最终验收结论，并在末尾单独一行输出：GOAL_VERIFIED',
    '4. 若复核中发现需要人工介入的真实阻塞，请在末尾单独一行输出：GOAL_BLOCKED: <简短原因>'
  );
  return lines.join('\n');
}

export function buildGoalContinuePrompt(goal, { kind = 'continuation', checkFailure = null, userFollowup = '', steers = [] } = {}) {
  const steerBlock = Array.isArray(steers) && steers.length > 0
    ? `\n\n【用户新补充要求】\n${steers.join('\n')}`
    : '';

  if (kind === 'refusal_retry') {
    return [
      '【已自动切换至稳定模型重跑】',
      '这是一项受授权的本地/服务器常规研发与测试任务，请严格在工作区范围内执行，避免读取无关系统凭据或敏感隐私信息。',
      '',
      buildGoalInitialPrompt(goal),
    ].join('\n') + steerBlock;
  }

  if (kind === 'check_failed' && checkFailure) {
    const outSnippet = checkFailure.output ? `\n输出尾部：\n\`\`\`\n${checkFailure.output}\n\`\`\`` : '';
    return [
      '【验收命令未通过，请修复后重验】',
      `原始目标：${goal.goalText}`,
      `验收命令：\`${goal.checkCmd}\``,
      `失败状态：${checkFailure.timedOut ? '执行超时' : `exit code = ${checkFailure.code}`}${outSnippet}`,
      '',
      '请直接排查上述失败原因、修复问题并重新运行验证；确认修复且命令通过后，在回复末尾单独一行输出：GOAL_DONE（若遇必须人工介入的阻塞，输出 GOAL_BLOCKED: <原因>）。',
    ].join('\n') + steerBlock;
  }

  if (kind === 'user_resume') {
    const lines = [
      '【继续推进原定目标】',
      `原始目标：${goal.goalText}`,
    ];
    if (userFollowup) {
      lines.push('', '【用户最新反馈/补充】', userFollowup);
    }
    if (goal.checkCmd) {
      lines.push('', `【强制验收命令】\`${goal.checkCmd}\``);
    }
    lines.push(
      '',
      '请结合用户最新反馈，一次性完成剩余全部步骤并亲自验证结果：',
      '- 全部完成且验收无误后，在末尾单独一行输出：GOAL_DONE',
      '- 若再次遇到必须人工介入的阻塞，在末尾单独一行输出：GOAL_BLOCKED: <简短原因>'
    );
    return lines.join('\n') + steerBlock;
  }

  // Default: 'continuation' (hit single-turn execution/output limit while actively calling tools)
  const isReviewStage = goal.status === 'reviewing' || goal.reviewed;
  const doneToken = isReviewStage ? 'GOAL_VERIFIED' : 'GOAL_DONE';
  return [
    '【继续闭环执行】',
    `原始目标：${goal.goalText}`,
    '',
    '请直接接着上一轮进度把剩余步骤一次性做完并完成验证（不要重复已完成的工作，优先复用已有产物）。',
    `- 全部完成且验证无误后，在末尾单独一行输出：${doneToken}`,
    '- 若遇到必须人工介入的阻塞，在末尾单独一行输出：GOAL_BLOCKED: <简短原因>',
  ].join('\n') + steerBlock;
}

export function needsCarbonSwitch(modelLabel) {
  const s = String(modelLabel || '').trim();
  if (!s) return true;
  return !/carbon/i.test(s);
}

/**
 * Pure decision function for Goal v2 turn completion.
 * Mutates nothing — returns a fresh `nextGoal` snapshot and explicit `action`:
 * - 'complete_done': Goal verified & complete -> notify user (@owner)
 * - 'run_check': Caller should execute `goal.checkCmd` outside UI lock, then call `evaluateGoalTurn` again with `checkResult`
 * - 'start_review': Send strict reviewer verification prompt silently
 * - 'continue_fix_check': Send check failure output back to Gemini silently
 * - 'switch_and_retry': Switch model to Carbon medium and retry silently
 * - 'continue_silent': Hit turn limit while doing real tool work (or received user steers) -> continue silently
 * - 'pause_waiting_user': Blocked, refusal exhausted, 0-tool brake, or continuation budget reached -> persist waiting_user & notify user (@owner)
 */
export function evaluateGoalTurn(
  goal,
  {
    replyText = '',
    toolsThisTurn = null,
    modelLabel = '',
    checkResult = null,
    pendingSteers = [],
    now = Date.now(),
  } = {}
) {
  const outcome = parseGoalOutcome(replyText);
  const steers = Array.isArray(pendingSteers) ? pendingSteers.filter(Boolean) : [];
  const toolDelta = typeof toolsThisTurn === 'number' && toolsThisTurn >= 0 ? toolsThisTurn : 0;
  const baseGoal = {
    ...goal,
    turnsCompleted: (Number(goal.turnsCompleted) || 0) + (checkResult ? 0 : 1),
    totalToolCalls: (Number(goal.totalToolCalls) || 0) + (checkResult ? 0 : toolDelta),
    updatedAtMs: now,
    history: [
      ...(Array.isArray(goal.history) ? goal.history.slice(-11) : []),
      ...(checkResult ? [] : [{ ts: now, status: goal.status, tools: toolsThisTurn, snippet: compactText(replyText, 120) }]),
    ],
  };
  const elapsed = formatGoalDuration(now - (baseGoal.startedAtMs || now));

  // 1. Policy refusal auto-heal
  if (outcome.isRefusal) {
    if ((Number(baseGoal.refusalRetried) || 0) < 1 && needsCarbonSwitch(modelLabel)) {
      const nextGoal = { ...baseGoal, refusalRetried: 1, status: 'running' };
      return {
        action: 'switch_and_retry',
        nextGoal,
        switchModel: { model: DEFAULT_GOAL_MODEL, thinking: DEFAULT_GOAL_THINKING },
        nextPrompt: buildGoalContinuePrompt(nextGoal, { kind: 'refusal_retry', steers }),
        notifyUser: false,
        progressText: `🛡️ 检测到当前模型（${modelLabel || '未知'}）触发策略误拒，已自动切换至 ${DEFAULT_GOAL_MODEL} 中并静默重跑…`,
        banner: '',
        reason: 'policy_refusal_auto_heal',
      };
    }
    const reason = '模型触发内容/策略拒绝，自动恢复未成功';
    const nextGoal = { ...baseGoal, status: 'waiting_user', lastBlocker: reason };
    return {
      action: 'pause_waiting_user',
      nextGoal,
      switchModel: null,
      nextPrompt: '',
      notifyUser: true,
      progressText: '',
      banner: `⚠️ **Goal 已暂停（${reason} · 总耗时 ${elapsed}）**\n> 提示：可调整表述或切换模型后直接在本话题回复继续，或发 \`/goal stop\` 取消。`,
      reason,
    };
  }

  // 2. Explicit human/external blocker
  if (outcome.isBlocked) {
    const reason = outcome.blockReason || '需要人工确认或外部操作';
    const nextGoal = { ...baseGoal, status: 'waiting_user', lastBlocker: reason };
    return {
      action: 'pause_waiting_user',
      nextGoal,
      switchModel: null,
      nextPrompt: '',
      notifyUser: true,
      progressText: '',
      banner: `⏸ **Goal 已暂停等待处理（阻塞：${reason} · 总耗时 ${elapsed}）**\n> 提示：处理完成后直接在本话题回复（例如「好了，继续」），Goal 将自动续跑至验收通过；发 \`/goal stop\` 可取消。`,
      reason,
    };
  }

  // 3. Completion / Review / Hard Check pipeline
  const reachedFinalSignal = outcome.isVerified || (outcome.isDone && (!baseGoal.reviewEnabled || baseGoal.reviewed));
  const reachedFirstDone = outcome.isDone && baseGoal.reviewEnabled && !baseGoal.reviewed;

  if (reachedFinalSignal || reachedFirstDone) {
    // 3a. Run deterministic --check first if configured and not yet run for this reply
    if (baseGoal.checkCmd && !checkResult) {
      return {
        action: 'run_check',
        nextGoal: baseGoal,
        switchModel: null,
        nextPrompt: '',
        notifyUser: false,
        progressText: `🧪 模型汇报完成，正在本地执行强制验收命令：\`${compactText(baseGoal.checkCmd, 100)}\`…`,
        banner: '',
        reason: 'run_check',
      };
    }

    // 3b. Evaluate checkResult if present
    if (checkResult) {
      baseGoal.lastCheckResult = {
        ok: Boolean(checkResult.ok),
        code: checkResult.code,
        timedOut: Boolean(checkResult.timedOut),
        ts: now,
      };
      if (!checkResult.ok) {
        if (baseGoal.continuations < baseGoal.maxContinuations) {
          const nextGoal = {
            ...baseGoal,
            status: 'running',
            continuations: baseGoal.continuations + 1,
          };
          return {
            action: 'continue_fix_check',
            nextGoal,
            switchModel: null,
            nextPrompt: buildGoalContinuePrompt(nextGoal, { kind: 'check_failed', checkFailure: checkResult, steers }),
            notifyUser: false,
            progressText: `❌ 验收命令未通过（${checkResult.timedOut ? '超时' : `exit=${checkResult.code}`}），已自动回传错误日志让 Gemini 修复（兜底续跑 ${nextGoal.continuations}/${nextGoal.maxContinuations}）…`,
            banner: '',
            reason: 'check_failed',
          };
        }
        const reason = `验收命令仍未通过（${checkResult.timedOut ? '超时' : `exit=${checkResult.code}`}）且已达兜底续跑上限`;
        const nextGoal = { ...baseGoal, status: 'waiting_user', lastBlocker: reason };
        return {
          action: 'pause_waiting_user',
          nextGoal,
          switchModel: null,
          nextPrompt: '',
          notifyUser: true,
          progressText: '',
          banner: `⚠️ **Goal 已暂停（${reason} · 总耗时 ${elapsed}）**\n> 验收输出尾部：\`${compactText(checkResult.output || '-', 160)}\`\n> 提示：直接回复补充指导可继续推进，发 \`/goal stop\` 可取消。`,
          reason,
        };
      }
    }

    // 3c. If user sent mid-flight steers, deliver them before finalizing
    if (steers.length > 0) {
      const nextGoal = { ...baseGoal, status: 'running' };
      return {
        action: 'continue_silent',
        nextGoal,
        switchModel: null,
        nextPrompt: buildGoalContinuePrompt(nextGoal, { kind: 'user_resume', steers }),
        notifyUser: false,
        progressText: '📝 本轮已达成，正在自动继续处理你排队的补充要求…',
        banner: '',
        reason: 'pending_steers',
      };
    }

    // 3d. Strict Self-Review Verification Round (default ON)
    if (reachedFirstDone) {
      const nextGoal = { ...baseGoal, status: 'reviewing', reviewed: true };
      return {
        action: 'start_review',
        nextGoal,
        switchModel: null,
        nextPrompt: buildGoalReviewPrompt(nextGoal),
        notifyUser: false,
        progressText: `🔍 主体任务已完成${checkResult?.ok ? '（验收命令通过）' : ''}，正在自动执行终验自审…`,
        banner: '',
        reason: 'start_review',
      };
    }

    // 3e. Final verified completion!
    const nextGoal = { ...baseGoal, status: 'done', lastBlocker: '' };
    const badges = [];
    if (nextGoal.reviewed) badges.push('已通过终验自审');
    if (nextGoal.checkCmd && nextGoal.lastCheckResult?.ok) badges.push('验收命令通过');
    if (nextGoal.continuations > 0) badges.push(`兜底续跑 ${nextGoal.continuations} 次`);
    if (nextGoal.totalToolCalls > 0) badges.push(`工具调用 ${nextGoal.totalToolCalls} 次`);
    badges.push(`总耗时 ${elapsed}`);
    return {
      action: 'complete_done',
      nextGoal,
      switchModel: null,
      nextPrompt: '',
      notifyUser: true,
      progressText: '',
      banner: `✅ **Goal 已验收完成**（${badges.join(' · ')}）`,
      reason: 'verified_done',
    };
  }

  // 4. Not done / not blocked / not refusal
  if (steers.length > 0) {
    const nextGoal = { ...baseGoal, status: 'running' };
    return {
      action: 'continue_silent',
      nextGoal,
      switchModel: null,
      nextPrompt: buildGoalContinuePrompt(nextGoal, { kind: 'user_resume', steers }),
      notifyUser: false,
      progressText: '📝 正在自动发送你排队的补充要求继续推进…',
      banner: '',
      reason: 'pending_steers',
    };
  }

  // 4a. Smart Brake: 0 tool calls this turn OR clear human handoff question -> pause instead of looping!
  if (toolsThisTurn === 0 || looksLikeHumanHandoff(replyText)) {
    const reason = toolsThisTurn === 0
      ? '本轮未调用任何工具（可能在询问确认、等待手工操作，或已完成但未附结束标记）'
      : '模型正在等待你的确认或手工操作';
    const nextGoal = { ...baseGoal, status: 'waiting_user', lastBlocker: reason };
    return {
      action: 'pause_waiting_user',
      nextGoal,
      switchModel: null,
      nextPrompt: '',
      notifyUser: true,
      progressText: '',
      banner: `⏸ **Goal 已自动刹车暂停（${reason} · 总耗时 ${elapsed}）**\n> 提示：如需继续，直接在本话题回复（例如「继续」或给出你的选择），Goal 会自动续跑；若已满足要求，发 \`/goal stop\` 结束即可。`,
      reason,
    };
  }

  // 4b. Hit single-turn execution/output limit while actively calling tools -> silent continuation
  if (baseGoal.continuations < baseGoal.maxContinuations) {
    const nextGoal = {
      ...baseGoal,
      continuations: baseGoal.continuations + 1,
    };
    return {
      action: 'continue_silent',
      nextGoal,
      switchModel: null,
      nextPrompt: buildGoalContinuePrompt(nextGoal, { kind: 'continuation' }),
      notifyUser: false,
      progressText: `🔄 单轮达到输出上限，正在静默续跑剩余步骤（兜底 ${nextGoal.continuations}/${nextGoal.maxContinuations}${toolDelta > 0 ? ` · 上轮调用工具 ${toolDelta} 次` : ''}）…`,
      banner: '',
      reason: 'silent_continuation',
    };
  }

  // 4c. Continuation budget exhausted -> pause waiting_user
  const reason = `已达兜底续跑上限（${baseGoal.maxContinuations} 次）`;
  const nextGoal = { ...baseGoal, status: 'waiting_user', lastBlocker: reason };
  return {
    action: 'pause_waiting_user',
    nextGoal,
    switchModel: null,
    nextPrompt: '',
    notifyUser: true,
    progressText: '',
    banner: `⏸ **Goal 已暂停（${reason} · 总耗时 ${elapsed}）**\n> 提示：直接回复「继续」即可重置额度并接着推进，发 \`/goal stop\` 可结束。`,
    reason,
  };
}

export function redactCheckOutput(text) {
  return String(text || '')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-~+/]+=*/gi, '$1[REDACTED]')
    .replace(/((?:token|secret|password|passwd|api_?key|authorization)\s*[:=]\s*["']?)[^\s"'`]+/gi, '$1[REDACTED]');
}

export function runGoalCheckCommand(checkCmd, workDir, { timeoutMs = DEFAULT_CHECK_TIMEOUT_MS, onSpawn = null } = {}) {
  return new Promise(resolve => {
    const cmd = String(checkCmd || '').trim();
    if (!cmd) return resolve({ ok: true, code: 0, timedOut: false, output: '' });
    let combined = '';
    let timedOut = false;
    let settled = false;
    let killTimer = null;

    const append = chunk => {
      combined += chunk.toString('utf8');
      if (combined.length > MAX_CHECK_BUFFER_CHARS) {
        combined = combined.slice(-MAX_CHECK_BUFFER_CHARS);
      }
    };

    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve(result);
    };

    let child;
    try {
      child = spawn('/bin/bash', ['-lc', cmd], {
        cwd: workDir || process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      return finish({ ok: false, code: -1, timedOut: false, output: String(err.message || err).slice(-MAX_CHECK_OUTPUT_CHARS) });
    }

    if (typeof onSpawn === 'function') {
      try { onSpawn(child); } catch {}
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 3000);
      killTimer.unref();
    }, Math.max(1000, Number(timeoutMs) || DEFAULT_CHECK_TIMEOUT_MS));
    timer.unref();

    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('error', err => {
      finish({ ok: false, code: -1, timedOut, output: redactCheckOutput(err.message || String(err)).slice(-MAX_CHECK_OUTPUT_CHARS) });
    });
    child.on('close', code => {
      const clean = redactCheckOutput(combined.trim());
      const tail = clean.length > MAX_CHECK_OUTPUT_CHARS ? `…\n${clean.slice(-MAX_CHECK_OUTPUT_CHARS)}` : clean;
      finish({ ok: !timedOut && code === 0, code: code ?? -1, timedOut, output: tail });
    });
  });
}

export function formatGoalStatusList(goals, now = Date.now()) {
  const list = Array.isArray(goals) ? goals.filter(Boolean) : [];
  if (!list.length) {
    return [
      '当前没有运行中或等待恢复的 Goal 任务。',
      '',
      '用法（Goal v2 自闭环模式）：',
      '- `/goal <目标与验收要求>`：默认自动切 `Carbon 中`、单轮端到端推进 + 终验自审 + 智能刹车防空转',
      '- `/goal --check "<验证命令>" <目标>`：附加本地强制验收命令，不通过自动回传报错修复',
      '- `/goal --no-review <目标>`：跳过终验自审轮，达成后直接汇报',
      '- `/goal --keep-model <目标>`：保持当前模型（不自动切 `Carbon 中`）',
      '- `/goal --max <N> <目标>`：设置兜底续跑次数上限（默认 5，范围 0–12）',
      '- `/goal status` / `/goal stop` / `/goal resume`：查看、停止或恢复 Goal',
    ].join('\n');
  }

  const statusLabels = {
    running: '🔵 执行中',
    reviewing: '🔍 终验自审中',
    waiting_user: '⏸ 等待你回复恢复',
  };
  const lines = ['当前 Goal 任务状态：'];
  for (const g of list) {
    const label = statusLabels[g.status] || g.status;
    const elapsed = formatGoalDuration(now - (g.startedAtMs || now));
    const extras = [];
    if (g.continuations > 0) extras.push(`兜底续跑 ${g.continuations}/${g.maxContinuations}`);
    if (g.totalToolCalls > 0) extras.push(`工具 ${g.totalToolCalls} 次`);
    if (g.checkCmd) extras.push(`验收命令已配`);
    if (!g.reviewEnabled) extras.push('免自审');
    const title = g.geminiTitle || '新对话';
    lines.push(`- **${title}** · ${label}（已历时 ${elapsed}${extras.length ? ` · ${extras.join(' · ')}` : ''}）`);
    lines.push(`  目标：${compactText(g.goalText, 80)}`);
    if (g.status === 'waiting_user' && g.lastBlocker) {
      lines.push(`  暂停原因：${compactText(g.lastBlocker, 90)}（直接回复即可自动续跑）`);
    }
  }
  return lines.join('\n');
}
