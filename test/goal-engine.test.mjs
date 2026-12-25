import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GOAL_MODEL,
  DEFAULT_GOAL_THINKING,
  DEFAULT_MAX_CONTINUATIONS,
  MAX_CONTINUATIONS_LIMIT,
  buildGoalContinuePrompt,
  buildGoalInitialPrompt,
  buildGoalReviewPrompt,
  createGoalRecord,
  evaluateGoalTurn,
  formatGoalStatusList,
  isPolicyRefusal,
  looksLikeHumanHandoff,
  parseGoalCommand,
  resumeGoalRecord,
  runGoalCheckCommand,
  stripGoalMarkers,
} from '../relays/gdev/goal-engine.mjs';

test('parseGoalCommand handles defaults, flags in any order, smart quotes, and trailing /goal', () => {
  const basic = parseGoalCommand('修复回归并验证全部测试通过/goal');
  assert.equal(basic.subcommand, 'start');
  assert.equal(basic.goalText, '修复回归并验证全部测试通过');
  assert.equal(basic.maxContinuations, DEFAULT_MAX_CONTINUATIONS);
  assert.equal(basic.reviewEnabled, true);
  assert.equal(basic.keepModel, false);
  assert.equal(basic.checkCmd, '');

  const full = parseGoalCommand('--no-review --keep-model --max 99 --check “npm test && echo ok” 完成发布前自检 /goal');
  assert.equal(full.subcommand, 'start');
  assert.equal(full.reviewEnabled, false);
  assert.equal(full.keepModel, true);
  assert.equal(full.maxContinuations, MAX_CONTINUATIONS_LIMIT);
  assert.equal(full.explicitMax, true);
  assert.equal(full.checkCmd, 'npm test && echo ok');
  assert.equal(full.goalText, '完成发布前自检');

  const zeroMax = parseGoalCommand("-m 0 --check 'pytest -q' 仅跑单轮");
  assert.equal(zeroMax.maxContinuations, 0);
  assert.equal(zeroMax.checkCmd, 'pytest -q');
  assert.equal(zeroMax.goalText, '仅跑单轮');

  assert.equal(parseGoalCommand('').subcommand, 'status');
  assert.equal(parseGoalCommand('status').subcommand, 'status');
  assert.equal(parseGoalCommand('stop').subcommand, 'stop');
  assert.equal(parseGoalCommand('停止').subcommand, 'stop');
  const res = parseGoalCommand('resume 手机已装好 APK，继续测速');
  assert.equal(res.subcommand, 'resume');
  assert.equal(res.note, '手机已装好 APK，继续测速');
});

test('buildGoalInitialPrompt enforces one-shot autonomy without artificial round counters', () => {
  const goal = createGoalRecord({
    goalText: '运行完整性能基准并输出报告',
    checkCmd: 'test -f report.md',
  });
  const prompt = buildGoalInitialPrompt(goal);
  assert.doesNotMatch(prompt, /第\s*\d+\s*\/\s*\d+\s*轮/);
  assert.doesNotMatch(prompt, /系统会自动发起下一轮/);
  assert.match(prompt, /一次性端到端完成/);
  assert.match(prompt, /GOAL_DONE/);
  assert.match(prompt, /GOAL_BLOCKED:/);
  assert.match(prompt, /test -f report\.md/);
});

test('policy refusal auto-heals by switching non-Carbon model to Carbon medium once, then pauses', () => {
  const goal = createGoalRecord({ goalText: '运行设备性能采样' });
  const refusal = '我可以协助处理多种类型的请求，但此请求似乎违反了我的准则。还有其他我可以为您尝试的吗？';
  assert.equal(isPolicyRefusal(refusal), true);

  const d1 = evaluateGoalTurn(goal, {
    replyText: refusal,
    toolsThisTurn: 0,
    modelLabel: 'Neon 中',
    now: goal.startedAtMs + 10_000,
  });
  assert.equal(d1.action, 'switch_and_retry');
  assert.deepEqual(d1.switchModel, { model: DEFAULT_GOAL_MODEL, thinking: DEFAULT_GOAL_THINKING });
  assert.equal(d1.notifyUser, false);
  assert.equal(d1.nextGoal.refusalRetried, 1);
  assert.match(d1.nextPrompt, /已自动切换至稳定模型重跑/);

  // Second refusal after already switching to Carbon -> pause waiting_user, do NOT loop
  const d2 = evaluateGoalTurn(d1.nextGoal, {
    replyText: refusal,
    toolsThisTurn: 0,
    modelLabel: 'Carbon 中',
    now: goal.startedAtMs + 25_000,
  });
  assert.equal(d2.action, 'pause_waiting_user');
  assert.equal(d2.notifyUser, true);
  assert.equal(d2.nextGoal.status, 'waiting_user');

  // Normal long report containing refusal words + GOAL_DONE must NOT trigger refusal
  assert.equal(isPolicyRefusal('检查了策略误拒提示「违反了我的准则」的修复。\n\nGOAL_DONE'), false);
});

test('smart brake pauses immediately on 0 tool calls or human handoff instead of spinning', () => {
  const goal = createGoalRecord({ goalText: '安装并测速' });

  const d0 = evaluateGoalTurn(goal, {
    replyText: '请确认你希望先跑 Level 1 还是 Level 3？',
    toolsThisTurn: 0,
    modelLabel: 'Carbon 中',
    now: goal.startedAtMs + 5000,
  });
  assert.equal(d0.action, 'pause_waiting_user');
  assert.equal(d0.notifyUser, true);
  assert.equal(d0.nextGoal.status, 'waiting_user');
  assert.match(d0.banner, /自动刹车暂停/);

  // Even when audit log is unavailable (toolsThisTurn === null), explicit handoff brakes cleanly
  assert.equal(looksLikeHumanHandoff('已把安装包传到手机，请先手动安装 APK，安装完成后告诉我。'), true);
  const dHandoff = evaluateGoalTurn(goal, {
    replyText: '已把安装包传到手机，请先手动安装 APK，安装完成后告诉我。',
    toolsThisTurn: null,
    modelLabel: 'Carbon 中',
    now: goal.startedAtMs + 8000,
  });
  assert.equal(dHandoff.action, 'pause_waiting_user');
  assert.equal(dHandoff.notifyUser, true);
});

test('active tool turn hitting output limit continues silently up to maxContinuations, then pauses', () => {
  let goal = createGoalRecord({ goalText: '重构大模块', maxContinuations: 2 });

  const d1 = evaluateGoalTurn(goal, {
    replyText: '已完成前两个文件重构，接下来继续处理第三个文件。',
    toolsThisTurn: 5,
    modelLabel: 'Carbon 中',
    now: goal.startedAtMs + 20_000,
  });
  assert.equal(d1.action, 'continue_silent');
  assert.equal(d1.notifyUser, false);
  assert.equal(d1.nextGoal.continuations, 1);
  assert.equal(d1.nextGoal.totalToolCalls, 5);

  const d2 = evaluateGoalTurn(d1.nextGoal, {
    replyText: '已完成第三个文件重构，准备跑单测。',
    toolsThisTurn: 3,
    modelLabel: 'Carbon 中',
    now: goal.startedAtMs + 40_000,
  });
  assert.equal(d2.action, 'continue_silent');
  assert.equal(d2.nextGoal.continuations, 2);
  assert.equal(d2.nextGoal.totalToolCalls, 8);

  const d3 = evaluateGoalTurn(d2.nextGoal, {
    replyText: '仍在修复最后一个用例。',
    toolsThisTurn: 2,
    modelLabel: 'Carbon 中',
    now: goal.startedAtMs + 60_000,
  });
  assert.equal(d3.action, 'pause_waiting_user');
  assert.equal(d3.notifyUser, true);
  assert.match(d3.reason, /上限/);
});

test('explicit GOAL_BLOCKED pauses and seamless resumeGoalRecord resets budget cleanly', () => {
  const goal = createGoalRecord({ goalText: '在测试机跑完整基准', checkCmd: 'test -f out.md' });
  const paused = evaluateGoalTurn(goal, {
    replyText: 'MIUI 限制了 USB 安装，请手工点击安装。\n\nGOAL_BLOCKED: 需要手机端手动安装 APK',
    toolsThisTurn: 6,
    modelLabel: 'Carbon 中',
    now: goal.startedAtMs + 30_000,
  });
  assert.equal(paused.action, 'pause_waiting_user');
  assert.equal(paused.notifyUser, true);
  assert.equal(paused.nextGoal.status, 'waiting_user');
  assert.equal(paused.nextGoal.lastBlocker, '需要手机端手动安装 APK');

  const resumed = resumeGoalRecord(paused.nextGoal, {
    now: goal.startedAtMs + 120_000,
    note: '装好了，继续测',
  });
  assert.equal(resumed.status, 'running');
  assert.equal(resumed.continuations, 0);
  assert.equal(resumed.refusalRetried, 0);
  assert.equal(resumed.resumeCount, 1);
  assert.equal(resumed.checkCmd, 'test -f out.md');
  const resumePrompt = buildGoalContinuePrompt(resumed, { kind: 'user_resume', userFollowup: '装好了，继续测' });
  assert.match(resumePrompt, /装好了，继续测/);
  assert.match(resumePrompt, /test -f out\.md/);
});

test('full --check + self-review verification pipeline catches failures and verifies review edits', () => {
  const goal = createGoalRecord({
    goalText: '修复解析器并确保单测全绿',
    checkCmd: 'npm test',
    reviewEnabled: true,
    maxContinuations: 3,
  });

  // 1. Model emits GOAL_DONE -> triggers --check first
  const dCheck1 = evaluateGoalTurn(goal, {
    replyText: '已修改解析器。\n\nGOAL_DONE',
    toolsThisTurn: 4,
    modelLabel: 'Carbon 中',
    now: goal.startedAtMs + 20_000,
  });
  assert.equal(dCheck1.action, 'run_check');
  assert.equal(dCheck1.notifyUser, false);

  // 2. Check fails -> feeds error log back silently
  const dFail = evaluateGoalTurn(dCheck1.nextGoal, {
    replyText: '已修改解析器。\n\nGOAL_DONE',
    toolsThisTurn: 4,
    modelLabel: 'Carbon 中',
    checkResult: { ok: false, code: 1, timedOut: false, output: 'AssertionError: expected 2 to equal 3' },
    now: goal.startedAtMs + 25_000,
  });
  assert.equal(dFail.action, 'continue_fix_check');
  assert.equal(dFail.notifyUser, false);
  assert.equal(dFail.nextGoal.continuations, 1);
  assert.match(dFail.nextPrompt, /exit code = 1/);
  assert.match(dFail.nextPrompt, /AssertionError/);

  // 3. Model fixes and emits GOAL_DONE again -> run_check -> pass -> start_review
  const dCheck2 = evaluateGoalTurn(dFail.nextGoal, {
    replyText: '已修复边界条件并复测。\n\nGOAL_DONE',
    toolsThisTurn: 3,
    modelLabel: 'Carbon 中',
    now: goal.startedAtMs + 50_000,
  });
  assert.equal(dCheck2.action, 'run_check');

  const dReview = evaluateGoalTurn(dCheck2.nextGoal, {
    replyText: '已修复边界条件并复测。\n\nGOAL_DONE',
    toolsThisTurn: 3,
    modelLabel: 'Carbon 中',
    checkResult: { ok: true, code: 0, timedOut: false, output: 'all tests passed' },
    now: goal.startedAtMs + 55_000,
  });
  assert.equal(dReview.action, 'start_review');
  assert.equal(dReview.notifyUser, false);
  assert.equal(dReview.nextGoal.status, 'reviewing');
  assert.equal(dReview.nextGoal.reviewed, true);
  assert.match(dReview.nextPrompt, /GOAL_VERIFIED/);

  // 4. Reviewer finishes with GOAL_VERIFIED -> re-runs --check -> pass -> complete_done
  const dCheckFinal = evaluateGoalTurn(dReview.nextGoal, {
    replyText: '逐项核查全部文件与测试通过。\n\nGOAL_VERIFIED',
    toolsThisTurn: 2,
    modelLabel: 'Carbon 中',
    now: goal.startedAtMs + 80_000,
  });
  assert.equal(dCheckFinal.action, 'run_check');

  const dDone = evaluateGoalTurn(dCheckFinal.nextGoal, {
    replyText: '逐项核查全部文件与测试通过。\n\nGOAL_VERIFIED',
    toolsThisTurn: 2,
    modelLabel: 'Carbon 中',
    checkResult: { ok: true, code: 0, timedOut: false, output: 'all tests passed' },
    now: goal.startedAtMs + 85_000,
  });
  assert.equal(dDone.action, 'complete_done');
  assert.equal(dDone.notifyUser, true);
  assert.equal(dDone.nextGoal.status, 'done');
  assert.match(dDone.banner, /已通过终验自审/);
  assert.match(dDone.banner, /验收命令通过/);
});

test('--no-review skips review round and completes directly on GOAL_DONE', () => {
  const goal = createGoalRecord({ goalText: '快速巡检', reviewEnabled: false });
  const d = evaluateGoalTurn(goal, {
    replyText: '巡检完毕，全部正常。\n\nGOAL_DONE',
    toolsThisTurn: 2,
    modelLabel: 'Carbon 中',
    now: goal.startedAtMs + 10_000,
  });
  assert.equal(d.action, 'complete_done');
  assert.equal(d.notifyUser, true);
  assert.doesNotMatch(d.banner, /已通过终验自审/);
});

test('runGoalCheckCommand executes locally, redacts secrets, and enforces timeouts', async () => {
  const okRes = await runGoalCheckCommand('echo hello-check', '/tmp', { timeoutMs: 5000 });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.code, 0);
  assert.equal(okRes.output, 'hello-check');

  const failRes = await runGoalCheckCommand('echo "Authorization: Bearer super_secret_tok" && exit 2', '/tmp', { timeoutMs: 5000 });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.code, 2);
  assert.doesNotMatch(failRes.output, /super_secret_tok/);
  assert.match(failRes.output, /\[REDACTED\]/);

  const toRes = await runGoalCheckCommand('sleep 5', '/tmp', { timeoutMs: 1000 });
  assert.equal(toRes.ok, false);
  assert.equal(toRes.timedOut, true);
});

test('stripGoalMarkers and formatGoalStatusList render clean output', () => {
  assert.equal(stripGoalMarkers('测试报告已生成。\n\nGOAL_VERIFIED'), '测试报告已生成。');
  assert.equal(stripGoalMarkers('需要手工处理。\nGOAL_BLOCKED: 设备锁屏'), '需要手工处理。');
  assert.match(formatGoalStatusList([]), /Goal v2/);

  const g = createGoalRecord({ geminiTitle: '🔧 性能测试', goalText: '完成双档采样', checkCmd: 'npm test' });
  g.status = 'waiting_user';
  g.lastBlocker = '需要手机点击安装';
  const rendered = formatGoalStatusList([g], g.startedAtMs + 65_000);
  assert.match(rendered, /🔧 性能测试/);
  assert.match(rendered, /等待你回复恢复/);
  assert.match(rendered, /需要手机点击安装/);
  assert.match(buildGoalReviewPrompt(g), /终验自审/);
});
