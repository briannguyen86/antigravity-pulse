import { normalizeLanguage } from './config.mjs';

const LOCALE_MAP = {
  vi: 'vi-VN',
  en: 'en-US',
  zh: 'zh-CN',
  ja: 'ja-JP',
  ko: 'ko-KR',
  es: 'es-ES',
};

export function getNumberLocale(lang) {
  return LOCALE_MAP[normalizeLanguage(lang, 'vi')] || 'en-US';
}

const DURATION_UNITS = {
  vi: { d: 'n', h: 'g', m: 'p', sep: ' ' },
  en: { d: 'd', h: 'h', m: 'm', sep: ' ' },
  zh: { d: '天', h: '小时', m: '分', sep: '' },
  ja: { d: '日', h: '時間', m: '分', sep: '' },
  ko: { d: '일', h: '시간', m: '분', sep: ' ' },
  es: { d: 'd', h: 'h', m: 'm', sep: ' ' },
};

export function formatCompactDuration(lang, totalSec) {
  const sec = Math.max(0, Math.round(Number(totalSec) || 0));
  const u = pick(DURATION_UNITS, lang);
  const minsTotal = Math.max(1, Math.round(sec / 60));
  if (minsTotal < 60) return `${minsTotal}${u.m}`;
  const hoursTotal = Math.floor(minsTotal / 60);
  const mins = minsTotal % 60;
  if (hoursTotal < 24) {
    return mins > 0 ? `${hoursTotal}${u.h}${u.sep}${mins}${u.m}` : `${hoursTotal}${u.h}`;
  }
  const days = Math.floor(hoursTotal / 24);
  const hours = hoursTotal % 24;
  return hours > 0 ? `${days}${u.d}${u.sep}${hours}${u.h}` : `${days}${u.d}`;
}

function pick(table, lang) {
  const code = normalizeLanguage(lang, 'vi');
  return table[code] || table.en;
}

function maybeLower(lang, text) {
  const code = normalizeLanguage(lang, 'vi');
  return code === 'vi' || code === 'en' || code === 'es' ? String(text).toLowerCase() : String(text);
}

const EFFICIENCY_HINTS = {
  vi: {
    handoff: ({ currCtx }) =>
      `Ngữ cảnh đã đạt ${currCtx}. Nên dùng Bàn giao phiên 1-Click để sang phiên mới gọn nhẹ, tránh chi phí input phình theo cấp số cộng.`,
    cache_reset: ({ cacheMissSteps, cost }) =>
      `Có ${cacheMissSteps} bước rớt cache ở ngữ cảnh lớn (tốn ~${cost} Input mới). Tránh đổi model hoặc bật/tắt plugin giữa chừng.`,
    thinking: ({ thinkingSharePct, cost }) =>
      `Token suy luận (Thinking) chiếm ${thinkingSharePct}% tổng Output (~${cost}). Hãy hạ Reasoning Effort về Medium/Low cho tác vụ sửa nhỏ.`,
    token_saver: ({ outputCostSharePct }) =>
      `Chi phí Output chiếm ${outputCostSharePct}% tổng chi phí phiên. Dùng /token-saver khi làm việc lặp lại để ép đọc chọn lọc và trả lời súc tích.`,
    static_overhead: ({ staticTokens }) =>
      `Chi phí tĩnh (Skills/Tools/Rules/MCP) đang chiếm ${staticTokens} token mỗi bước. Mở tab Tối ưu để rà soát và tắt bớt plugin/MCP ít dùng.`,
  },
  en: {
    handoff: ({ currCtx }) =>
      `Context reached ${currCtx}. Use Smart Handoff to start a fresh lean session and avoid O(N²) input cost growth.`,
    cache_reset: ({ cacheMissSteps, cost }) =>
      `${cacheMissSteps} cache-miss spike(s) on large context cost ~${cost}. Avoid switching models or toggling plugins mid-session.`,
    thinking: ({ thinkingSharePct, cost }) =>
      `Thinking accounts for ${thinkingSharePct}% of output tokens (~${cost}). Drop Reasoning Effort to Medium/Low for simple edits.`,
    token_saver: ({ outputCostSharePct }) =>
      `Output cost is ${outputCostSharePct}% of session spend. Invoke /token-saver on routine edits for terse replies and targeted reads.`,
    static_overhead: ({ staticTokens }) =>
      `Static Skills/Tools/Rules overhead is ${staticTokens} tokens/step. Check the Optimize tab to disable unused plugins/MCP servers.`,
  },
  zh: {
    handoff: ({ currCtx }) =>
      `上下文已达 ${currCtx}。建议一键使用智能交接（Smart Handoff）开启轻量新会话，避免输入成本二次方膨胀。`,
    cache_reset: ({ cacheMissSteps, cost }) =>
      `大上下文出现 ${cacheMissSteps} 次缓存未命中（额外花费 ~${cost}）。请避免中途切换模型或开关插件。`,
    thinking: ({ thinkingSharePct, cost }) =>
      `思考（Thinking）占输出 Token 的 ${thinkingSharePct}%（~${cost}）。简单修改可将 Reasoning Effort 降至 Medium/Low。`,
    token_saver: ({ outputCostSharePct }) =>
      `输出成本占会话总支出的 ${outputCostSharePct}%。日常编辑可调用 /token-saver，实现精准按行读取与精简回复。`,
    static_overhead: ({ staticTokens }) =>
      `静态开销（Skills/Tools/Rules/MCP）每步占用 ${staticTokens} Token。可在“优化”标签页关闭不常用插件/MCP。`,
  },
  ja: {
    handoff: ({ currCtx }) =>
      `コンテキストが ${currCtx} に達しました。Smart Handoff で軽量な新規セッションへ移行し、入力コストの増大を防いでください。`,
    cache_reset: ({ cacheMissSteps, cost }) =>
      `大きなコンテキストでキャッシュミスが ${cacheMissSteps} 回発生しました（約 ${cost}）。途中のモデル切替やプラグイン変更を避けてください。`,
    thinking: ({ thinkingSharePct, cost }) =>
      `Thinking が全出力トークンの ${thinkingSharePct}%（約 ${cost}）を占めています。軽微な修正では Reasoning Effort を Medium/Low に下げてください。`,
    token_saver: ({ outputCostSharePct }) =>
      `出力コストがセッション全体の ${outputCostSharePct}% です。反復作業では /token-saver を呼び出して簡潔な応答と部分読み取りに切り替えてください。`,
    static_overhead: ({ staticTokens }) =>
      `静的オーバーヘッド（Skills/Tools/Rules/MCP）が毎ステップ ${staticTokens} トークン消費しています。「最適化」タブで不要な項目を無効化してください。`,
  },
  ko: {
    handoff: ({ currCtx }) =>
      `컨텍스트가 ${currCtx}에 도달했습니다. Smart Handoff로 가벼운 새 세션을 시작해 입력 비용 급증을 방지하세요.`,
    cache_reset: ({ cacheMissSteps, cost }) =>
      `대용량 컨텍스트에서 캐시 미스가 ${cacheMissSteps}회 발생했습니다(~${cost}). 세션 중간에 모델이나 플러그인을 바꾸지 마세요.`,
    thinking: ({ thinkingSharePct, cost }) =>
      `Thinking이 출력 토큰의 ${thinkingSharePct}%(~${cost})를 차지합니다. 간단한 수정에는 Reasoning Effort를 Medium/Low로 낮추세요.`,
    token_saver: ({ outputCostSharePct }) =>
      `출력 비용이 전체의 ${outputCostSharePct}%입니다. 반복 수정에는 /token-saver를 호출해 핵심만 읽고 간결하게 응답받으세요.`,
    static_overhead: ({ staticTokens }) =>
      `정적 오버헤드(Skills/Tools/Rules/MCP)가 단계당 ${staticTokens} 토큰입니다. 최적화 탭에서 미사용 플러그인/MCP를 끄세요.`,
  },
  es: {
    handoff: ({ currCtx }) =>
      `El contexto alcanzó ${currCtx}. Usa Smart Handoff para abrir una sesión nueva ligera y evitar el crecimiento cuadrático del costo de entrada.`,
    cache_reset: ({ cacheMissSteps, cost }) =>
      `${cacheMissSteps} fallo(s) de caché en contexto grande costaron ~${cost}. Evita cambiar de modelo o activar/desactivar plugins a mitad de sesión.`,
    thinking: ({ thinkingSharePct, cost }) =>
      `Thinking representa el ${thinkingSharePct}% del output (~${cost}). Baja Reasoning Effort a Medium/Low en ediciones simples.`,
    token_saver: ({ outputCostSharePct }) =>
      `El costo de output es el ${outputCostSharePct}% del gasto total. Invoca /token-saver en tareas rutinarias para respuestas breves y lecturas puntuales.`,
    static_overhead: ({ staticTokens }) =>
      `La sobrecarga estática (Skills/Tools/Rules/MCP) consume ${staticTokens} tokens/paso. Revisa la pestaña Optimizar para desactivar plugins/MCP sin uso.`,
  },
};

export function formatEfficiencyHint(lang, code, params) {
  const dict = pick(EFFICIENCY_HINTS, lang);
  const fn = dict[code] || EFFICIENCY_HINTS.en[code];
  return fn ? fn(params) : '';
}

const OPTIMUM_MESSAGES = {
  vi: {
    earlyLabel: 'Mới bắt đầu',
    earlyReason: ({ n, turnsText, ctx }) => `Mới ${n} bước${turnsText}, ngữ cảnh ${ctx} — cứ tiếp tục thoải mái.`,
    turnsSuffix: (u) => (u > 0 ? ` (${u} lượt hỏi)` : ''),
    stateNew: 'Nên tạo mới',
    stateOk: 'Tiếp tục',
    stateNear: 'Sắp tới hạn',
    ctxExceeded: ({ ctx, ceil }) => `Ngữ cảnh ${ctx} đã vượt ngưỡng ${ceil}`,
    ctxApproaching: ({ ctx, pct, ceil }) => `Ngữ cảnh ${ctx} (${pct}% ngưỡng ${ceil}), sắp chạm trần`,
    ctxNormal: ({ ctx, pct, ceil }) => `Ngữ cảnh ${ctx} (${pct}% ngưỡng ${ceil})`,
    cacheLow: ({ pct, delta }) => `cache gần đây thấp (${pct}%, nạp mới ~${delta} tok/bước)`,
    cacheStrong: ({ pct, delta }) => `cache rất tốt (${pct}%, chỉ +${delta} tok mới/bước)`,
    cacheNormal: ({ pct, delta }) => `cache gần đây ${pct}% (+${delta} tok mới/bước)`,
    cacheDropped: ({ step }) => `vừa mất cache ở bước #${step}`,
    marginal: ({ marginal, mean, ratio }) => `biên ${marginal}/bước vs TB ${mean}/bước (x${ratio})`,
  },
  en: {
    earlyLabel: 'Early stage',
    earlyReason: ({ n, turnsText, ctx }) => `Only ${n} metered steps${turnsText}, context ${ctx} — healthy to continue.`,
    turnsSuffix: (u) => (u > 0 ? ` (${u} turns)` : ''),
    stateNew: 'Start fresh',
    stateOk: 'Continue',
    stateNear: 'Nearing limit',
    ctxExceeded: ({ ctx, ceil }) => `Context ${ctx} exceeded ${ceil} ceiling`,
    ctxApproaching: ({ ctx, pct, ceil }) => `Context ${ctx} (${pct}% of ${ceil}), approaching ceiling`,
    ctxNormal: ({ ctx, pct, ceil }) => `Context ${ctx} (${pct}% of ${ceil})`,
    cacheLow: ({ pct, delta }) => `low recent cache (${pct}%, +${delta} new tok/step)`,
    cacheStrong: ({ pct, delta }) => `strong cache (${pct}%, only +${delta} new tok/step)`,
    cacheNormal: ({ pct, delta }) => `recent cache ${pct}% (+${delta} new tok/step)`,
    cacheDropped: ({ step }) => `cache dropped at step #${step}`,
    marginal: ({ marginal, mean, ratio }) => `marginal ${marginal}/step vs avg ${mean}/step (x${ratio})`,
  },
  zh: {
    earlyLabel: '初期阶段',
    earlyReason: ({ n, turnsText, ctx }) => `仅执行 ${n} 步${turnsText}，上下文 ${ctx} — 可放心继续。`,
    turnsSuffix: (u) => (u > 0 ? `（${u} 轮对话）` : ''),
    stateNew: '建议新建会话',
    stateOk: '继续使用',
    stateNear: '接近上限',
    ctxExceeded: ({ ctx, ceil }) => `上下文 ${ctx} 已超过上限 ${ceil}`,
    ctxApproaching: ({ ctx, pct, ceil }) => `上下文 ${ctx}（已用 ${ceil} 的 ${pct}%），接近上限`,
    ctxNormal: ({ ctx, pct, ceil }) => `上下文 ${ctx}（占上限 ${ceil} 的 ${pct}%）`,
    cacheLow: ({ pct, delta }) => `近期缓存偏低（${pct}%，每步新增 +${delta} tok）`,
    cacheStrong: ({ pct, delta }) => `缓存极佳（${pct}%，每步仅新增 +${delta} tok）`,
    cacheNormal: ({ pct, delta }) => `近期缓存 ${pct}%（每步新增 +${delta} tok）`,
    cacheDropped: ({ step }) => `第 #${step} 步发生缓存失效`,
    marginal: ({ marginal, mean, ratio }) => `边际成本 ${marginal}/步 vs 均值 ${mean}/步 (x${ratio})`,
  },
  ja: {
    earlyLabel: '初期段階',
    earlyReason: ({ n, turnsText, ctx }) => `計測 ${n} ステップ${turnsText}、コンテキスト ${ctx} — 問題なく続行できます。`,
    turnsSuffix: (u) => (u > 0 ? `（${u} ターン）` : ''),
    stateNew: '新規推奨',
    stateOk: '続行可能',
    stateNear: '上限間近',
    ctxExceeded: ({ ctx, ceil }) => `コンテキスト ${ctx} が上限 ${ceil} を超過しました`,
    ctxApproaching: ({ ctx, pct, ceil }) => `コンテキスト ${ctx}（${ceil} の ${pct}%）、上限に接近中`,
    ctxNormal: ({ ctx, pct, ceil }) => `コンテキスト ${ctx}（${ceil} の ${pct}%）`,
    cacheLow: ({ pct, delta }) => `直近キャッシュ率低下（${pct}%、+${delta} 新規 tok/ステップ）`,
    cacheStrong: ({ pct, delta }) => `キャッシュ良好（${pct}%、+${delta} 新規 tok/ステップ）`,
    cacheNormal: ({ pct, delta }) => `直近キャッシュ ${pct}%（+${delta} 新規 tok/ステップ）`,
    cacheDropped: ({ step }) => `ステップ #${step} でキャッシュ低下`,
    marginal: ({ marginal, mean, ratio }) => `直近 ${marginal}/ステップ vs 平均 ${mean}/ステップ (x${ratio})`,
  },
  ko: {
    earlyLabel: '초기 단계',
    earlyReason: ({ n, turnsText, ctx }) => `측정 ${n}단계${turnsText}, 컨텍스트 ${ctx} — 계속 진행해도 좋습니다.`,
    turnsSuffix: (u) => (u > 0 ? ` (${u}턴)` : ''),
    stateNew: '새 세션 권장',
    stateOk: '계속 진행',
    stateNear: '한도 임박',
    ctxExceeded: ({ ctx, ceil }) => `컨텍스트 ${ctx}이(가) 상한 ${ceil}을(를) 초과함`,
    ctxApproaching: ({ ctx, pct, ceil }) => `컨텍스트 ${ctx}(${ceil}의 ${pct}%), 상한에 근접`,
    ctxNormal: ({ ctx, pct, ceil }) => `컨텍스트 ${ctx}(${ceil}의 ${pct}%)`,
    cacheLow: ({ pct, delta }) => `최근 캐시 낮음(${pct}%, +${delta} 신규 tok/단계)`,
    cacheStrong: ({ pct, delta }) => `캐시 매우 양호(${pct}%, +${delta} 신규 tok/단계)`,
    cacheNormal: ({ pct, delta }) => `최근 캐시 ${pct}%(+${delta} 신규 tok/단계)`,
    cacheDropped: ({ step }) => `#${step}단계에서 캐시 손실`,
    marginal: ({ marginal, mean, ratio }) => `최근 ${marginal}/단계 vs 평균 ${mean}/단계 (x${ratio})`,
  },
  es: {
    earlyLabel: 'Etapa inicial',
    earlyReason: ({ n, turnsText, ctx }) => `Solo ${n} pasos medidos${turnsText}, contexto ${ctx} — saludable para continuar.`,
    turnsSuffix: (u) => (u > 0 ? ` (${u} turnos)` : ''),
    stateNew: 'Iniciar nueva',
    stateOk: 'Continuar',
    stateNear: 'Cerca del límite',
    ctxExceeded: ({ ctx, ceil }) => `Contexto ${ctx} superó el tope de ${ceil}`,
    ctxApproaching: ({ ctx, pct, ceil }) => `Contexto ${ctx} (${pct}% de ${ceil}), acercándose al tope`,
    ctxNormal: ({ ctx, pct, ceil }) => `Contexto ${ctx} (${pct}% de ${ceil})`,
    cacheLow: ({ pct, delta }) => `caché reciente baja (${pct}%, +${delta} tok nuevos/paso)`,
    cacheStrong: ({ pct, delta }) => `caché sólida (${pct}%, solo +${delta} tok nuevos/paso)`,
    cacheNormal: ({ pct, delta }) => `caché reciente ${pct}% (+${delta} tok nuevos/paso)`,
    cacheDropped: ({ step }) => `la caché cayó en el paso #${step}`,
    marginal: ({ marginal, mean, ratio }) => `marginal ${marginal}/paso vs prom. ${mean}/paso (x${ratio})`,
  },
};

export function getOptimumStrings(lang) {
  return pick(OPTIMUM_MESSAGES, lang);
}

const COST_TREND_MESSAGES = {
  vi: {
    noData: 'Chưa có dữ liệu',
    notEnoughSteps: 'Chưa đủ bước',
    noMeteredSteps: 'Chưa có bước gọi model nào.',
    volHigh: 'Dao động mạnh',
    volFew: 'Chưa đủ bước',
    volStable: 'Ổn định',
    volModerate: 'Dao động vừa',
    trendFlat: 'Đi ngang',
    trendFew: 'Chưa đủ bước',
    trendUpFast: 'Tăng nhanh',
    trendUp: 'Tăng nhẹ',
    trendDown: 'Đang giảm',
    summary: ({ pctSign, halfChangePct, sign, slope, volLabel, min, max }) =>
      `Nửa sau so với nửa đầu ${pctSign}${halfChangePct}% (tốc độ ${sign}${slope}/bước); ${volLabel} (${min}–${max}).`,
  },
  en: {
    noData: 'No data',
    notEnoughSteps: 'Not enough steps',
    noMeteredSteps: 'No metered model steps yet.',
    volHigh: 'High volatility',
    volFew: 'Too few steps',
    volStable: 'Stable',
    volModerate: 'Moderate swing',
    trendFlat: 'Flat',
    trendFew: 'Too few steps',
    trendUpFast: 'Rising fast',
    trendUp: 'Rising mildly',
    trendDown: 'Decreasing',
    summary: ({ pctSign, halfChangePct, sign, slope, volLabel, min, max }) =>
      `Second half vs first half ${pctSign}${halfChangePct}% (slope ${sign}${slope}/step); ${volLabel} (${min}–${max}).`,
  },
  zh: {
    noData: '暂无数据',
    notEnoughSteps: '步数不足',
    noMeteredSteps: '尚无已计费的模型步骤。',
    volHigh: '波动较大',
    volFew: '步数过少',
    volStable: '稳定',
    volModerate: '中等波动',
    trendFlat: '平稳',
    trendFew: '步数过少',
    trendUpFast: '快速上升',
    trendUp: '温和上升',
    trendDown: '正在下降',
    summary: ({ pctSign, halfChangePct, sign, slope, volLabel, min, max }) =>
      `后半程较前半程 ${pctSign}${halfChangePct}%（斜率 ${sign}${slope}/步）；${volLabel}（${min}–${max}）。`,
  },
  ja: {
    noData: 'データなし',
    notEnoughSteps: 'ステップ不足',
    noMeteredSteps: '計測されたモデルステップはまだありません。',
    volHigh: '変動大',
    volFew: 'ステップ不足',
    volStable: '安定',
    volModerate: '中程度の変動',
    trendFlat: '横ばい',
    trendFew: 'ステップ不足',
    trendUpFast: '急上昇',
    trendUp: '緩やかに上昇',
    trendDown: '減少傾向',
    summary: ({ pctSign, halfChangePct, sign, slope, volLabel, min, max }) =>
      `後半 vs 前半 ${pctSign}${halfChangePct}%（傾き ${sign}${slope}/ステップ）；${volLabel}（${min}–${max}）。`,
  },
  ko: {
    noData: '데이터 없음',
    notEnoughSteps: '단계 부족',
    noMeteredSteps: '계측된 모델 단계가 아직 없습니다.',
    volHigh: '변동성 높음',
    volFew: '단계 수 부족',
    volStable: '안정적',
    volModerate: '보통 변동',
    trendFlat: '보합세',
    trendFew: '단계 수 부족',
    trendUpFast: '급격히 상승',
    trendUp: '완만히 상승',
    trendDown: '감소 중',
    summary: ({ pctSign, halfChangePct, sign, slope, volLabel, min, max }) =>
      `후반부 vs 전반부 ${pctSign}${halfChangePct}%(기울기 ${sign}${slope}/단계); ${volLabel}(${min}–${max}).`,
  },
  es: {
    noData: 'Sin datos',
    notEnoughSteps: 'Pocos pasos',
    noMeteredSteps: 'Aún no hay pasos de modelo medidos.',
    volHigh: 'Alta volatilidad',
    volFew: 'Muy pocos pasos',
    volStable: 'Estable',
    volModerate: 'Variación moderada',
    trendFlat: 'Estable',
    trendFew: 'Muy pocos pasos',
    trendUpFast: 'Subiendo rápido',
    trendUp: 'Subida leve',
    trendDown: 'En descenso',
    summary: ({ pctSign, halfChangePct, sign, slope, volLabel, min, max }) =>
      `Segunda mitad vs primera ${pctSign}${halfChangePct}% (pendiente ${sign}${slope}/paso); ${volLabel} (${min}–${max}).`,
  },
};

export function getCostTrendStrings(lang) {
  const s = pick(COST_TREND_MESSAGES, lang);
  return { ...s, formatVol: (v) => maybeLower(lang, v) };
}

const HANDOFF_MESSAGES = {
  vi: {
    header: (title, shortId) => `Tiếp nối công việc từ phiên trước "${title}" (${shortId}):`,
    goal: (text) => `- Mục tiêu ban đầu: ${text}`,
    recentReqs: (joined) => `- Các yêu cầu gần nhất:\n  ${joined}`,
    latestReq: (text) => `- Yêu cầu gần nhất: ${text}`,
    touched: (list) => `- Tệp & thao tác chính: ${list}`,
    latestState: (text) => `- Trạng thái/kết quả gần nhất: ${text}`,
    openError: (text) => `- Lỗi còn tồn đọng: ${text}`,
    closing: '- Hãy tiếp tục từ mốc này, chỉ đọc đúng phần mã nguồn liên quan để tiết kiệm ngữ cảnh.',
    newTitle: (title) => `Tiếp nối: ${title}`,
  },
  en: {
    header: (title, shortId) => `Continue work from previous session "${title}" (${shortId}):`,
    goal: (text) => `- Original goal: ${text}`,
    recentReqs: (joined) => `- Recent requests:\n  ${joined}`,
    latestReq: (text) => `- Latest request: ${text}`,
    touched: (list) => `- Files / actions touched: ${list}`,
    latestState: (text) => `- Latest state: ${text}`,
    openError: (text) => `- Open error to resolve: ${text}`,
    closing: '- Please inspect only the relevant files/lines and continue cleanly from this checkpoint.',
    newTitle: (title) => `Cont: ${title}`,
  },
  zh: {
    header: (title, shortId) => `接续上一会话 "${title}" (${shortId}) 的工作：`,
    goal: (text) => `- 初始目标：${text}`,
    recentReqs: (joined) => `- 最近请求：\n  ${joined}`,
    latestReq: (text) => `- 最新请求：${text}`,
    touched: (list) => `- 涉及文件与主要操作：${list}`,
    latestState: (text) => `- 最新状态/结果：${text}`,
    openError: (text) => `- 待解决错误：${text}`,
    closing: '- 请仅读取相关文件及行范围，从此检查点继续高效推进以节省上下文。',
    newTitle: (title) => `接续: ${title}`,
  },
  ja: {
    header: (title, shortId) => `前回のセッション "${title}" (${shortId}) から作業を引き継ぎます：`,
    goal: (text) => `- 当初の目的: ${text}`,
    recentReqs: (joined) => `- 直近のリクエスト:\n  ${joined}`,
    latestReq: (text) => `- 最新のリクエスト: ${text}`,
    touched: (list) => `- 対象ファイルと主な操作: ${list}`,
    latestState: (text) => `- 最新の状態/結果: ${text}`,
    openError: (text) => `- 未解決のエラー: ${text}`,
    closing: '- 関連ファイル・該当行のみを確認し、このチェックポイントから簡潔に続行してください。',
    newTitle: (title) => `引継: ${title}`,
  },
  ko: {
    header: (title, shortId) => `이전 세션 "${title}" (${shortId})의 작업을 이어서 진행합니다:`,
    goal: (text) => `- 초기 목표: ${text}`,
    recentReqs: (joined) => `- 최근 요청:\n  ${joined}`,
    latestReq: (text) => `- 마지막 요청: ${text}`,
    touched: (list) => `- 관련 파일 및 주요 작업: ${list}`,
    latestState: (text) => `- 최근 상태/결과: ${text}`,
    openError: (text) => `- 남은 오류: ${text}`,
    closing: '- 관련된 파일과 줄만 선택적으로 읽어 컨텍스트를 절약하며 이 지점부터 계속 진행하세요.',
    newTitle: (title) => `이어서: ${title}`,
  },
  es: {
    header: (title, shortId) => `Continuar trabajo de la sesión anterior "${title}" (${shortId}):`,
    goal: (text) => `- Objetivo original: ${text}`,
    recentReqs: (joined) => `- Solicitudes recientes:\n  ${joined}`,
    latestReq: (text) => `- Última solicitud: ${text}`,
    touched: (list) => `- Archivos y acciones clave: ${list}`,
    latestState: (text) => `- Estado más reciente: ${text}`,
    openError: (text) => `- Error pendiente por resolver: ${text}`,
    closing: '- Inspecciona solo los archivos y líneas relevantes y continúa limpiamente desde este punto.',
    newTitle: (title) => `Cont: ${title}`,
  },
};

export function getHandoffStrings(lang) {
  return pick(HANDOFF_MESSAGES, lang);
}

const AUDIT_MESSAGES = {
  vi: {
    heavyPlugins: (names) =>
      `Plugin đang bật nặng nhất: ${names}. Tắt bớt plugin chưa dùng trong Customizations để giảm token tĩnh mỗi bước.`,
    activeMcp: (count) =>
      `Có ${count} MCP server đang bật chèn schema vào mọi lượt. Tắt các server chưa dùng sẽ giảm tải prompt đáng kể.`,
    globalRules: (tok) =>
      `Global Rules (~${tok} token) được nạp ở mọi lượt. Nên giữ GEMINI.md / AGENTS.md ngắn gọn.`,
  },
  en: {
    heavyPlugins: (names) =>
      `Heaviest enabled plugins on disk: ${names}. Disable unused plugins in Customizations to trim fixed per-step input.`,
    activeMcp: (count) =>
      `${count} active MCP servers inject tool schemas into every turn. Disable servers you do not need in this project.`,
    globalRules: (tok) =>
      `Global Rules (${tok} est. tokens) load unconditionally on every turn. Keep global rules concise.`,
  },
  zh: {
    heavyPlugins: (names) =>
      `磁盘上静态占用最高的已启用插件：${names}。在 Customizations 中停用暂不需要的插件可降低每步固定输入。`,
    activeMcp: (count) =>
      `当前有 ${count} 个活跃 MCP 服务器向每轮请求注入工具 Schema。关闭本项目不需要的服务可显著瘦身。`,
    globalRules: (tok) =>
      `全局规则（约 ${tok} Token）会在每一轮无条件加载，建议精简 GEMINI.md / AGENTS.md。`,
  },
  ja: {
    heavyPlugins: (names) =>
      `有効なプラグインのうち負荷が重いもの: ${names}。使わないプラグインを無効化して毎ステップの固定入力を削減できます。`,
    activeMcp: (count) =>
      `${count} 個のアクティブな MCP サーバーが毎ターンツールスキーマを注入しています。不要なサーバーを停止してください。`,
    globalRules: (tok) =>
      `Global Rules（推定 ${tok} トークン）は毎ターン読み込まれます。GEMINI.md / AGENTS.md は簡潔に保ってください。`,
  },
  ko: {
    heavyPlugins: (names) =>
      `활성 플러그인 중 정적 부하가 큰 항목: ${names}. 미사용 플러그인을 비활성화하면 단계당 고정 토큰을 줄일 수 있습니다.`,
    activeMcp: (count) =>
      `활성화된 MCP 서버 ${count}개가 매 턴 도구 스키마를 주입합니다. 프로젝트에 불필요한 서버를 끄세요.`,
    globalRules: (tok) =>
      `전역 규칙(약 ${tok} 토큰)이 매 턴 무조건 로드됩니다. GEMINI.md / AGENTS.md를 간결하게 유지하세요.`,
  },
  es: {
    heavyPlugins: (names) =>
      `Plugins activos más pesados en disco: ${names}. Desactiva los que no uses en Customizations para reducir entrada fija por paso.`,
    activeMcp: (count) =>
      `${count} servidores MCP activos inyectan esquemas de herramientas en cada turno. Desactiva los innecesarios en este proyecto.`,
    globalRules: (tok) =>
      `Las reglas globales (~${tok} tokens est.) se cargan en cada turno. Mantén GEMINI.md / AGENTS.md concisos.`,
  },
};

export function getAuditStrings(lang) {
  return pick(AUDIT_MESSAGES, lang);
}

const DIGEST_MESSAGES = {
  vi: {
    offline: 'ngoại tuyến',
    sessionWord: 'Phiên',
    scoreWord: 'điểm',
    noSession: 'Chưa có dữ liệu phiên.',
    staticLabel: 'Chi phí tĩnh',
    stepWord: 'bước',
    noAction: '→ Không cần hành động.',
    resetSuffix: (m) => (m ? ` · reset ${formatCompactDuration('vi', m * 60)}` : ''),
    handoffAction: 'Ngữ cảnh gần trần: bàn giao sang phiên mới (Smart Handoff).',
    quotaLowAction: (pool, pct, m) =>
      `Quota "${pool}" còn ${pct}%${m ? ` (reset sau ${formatCompactDuration('vi', m * 60)})` : ''}: đổi model/tài khoản hoặc chờ reset.`,
    staticAction: (tok) => `Chi phí tĩnh ~${tok}/bước: tắt bớt plugin/MCP ít dùng.`,
  },
  en: {
    offline: 'offline',
    sessionWord: 'Session',
    scoreWord: 'score',
    noSession: 'No active session data.',
    staticLabel: 'Static overhead',
    stepWord: 'step',
    noAction: '→ No action needed.',
    resetSuffix: (m) => (m ? ` · reset ${formatCompactDuration('en', m * 60)}` : ''),
    handoffAction: 'Context near limit: start a fresh session with Smart Handoff.',
    quotaLowAction: (pool, pct, m) =>
      `Quota "${pool}" at ${pct}%${m ? ` (resets in ${formatCompactDuration('en', m * 60)})` : ''}: switch model/account or wait.`,
    staticAction: (tok) => `Static overhead ~${tok}/step: disable unused plugins/MCP.`,
  },
  zh: {
    offline: '离线',
    sessionWord: '会话',
    scoreWord: '评分',
    noSession: '暂无活动会话数据。',
    staticLabel: '静态开销',
    stepWord: '步',
    noAction: '→ 无需额外操作。',
    resetSuffix: (m) => (m ? ` · ${formatCompactDuration('zh', m * 60)}后重置` : ''),
    handoffAction: '上下文接近上限：请使用 Smart Handoff 开启轻量新会话。',
    quotaLowAction: (pool, pct, m) =>
      `配额 "${pool}" 仅剩 ${pct}%${m ? `（${formatCompactDuration('zh', m * 60)}后重置）` : ''}：请切换模型/账号或等待重置。`,
    staticAction: (tok) => `静态开销 ~${tok}/步：建议关闭不常用插件/MCP。`,
  },
  ja: {
    offline: 'オフライン',
    sessionWord: 'セッション',
    scoreWord: 'スコア',
    noSession: 'アクティブなセッションデータがありません。',
    staticLabel: '静的オーバーヘッド',
    stepWord: 'ステップ',
    noAction: '→ 対応不要です。',
    resetSuffix: (m) => (m ? ` · ${formatCompactDuration('ja', m * 60)}後リセット` : ''),
    handoffAction: 'コンテキスト上限間近：Smart Handoff で新規セッションへ移行してください。',
    quotaLowAction: (pool, pct, m) =>
      `クォータ "${pool}" 残り ${pct}%${m ? `（${formatCompactDuration('ja', m * 60)}後にリセット）` : ''}：モデル/アカウント切替または待機。`,
    staticAction: (tok) => `静的負荷 ~${tok}/ステップ：未使用のプラグイン/MCPを無効化してください。`,
  },
  ko: {
    offline: '오프라인',
    sessionWord: '세션',
    scoreWord: '점수',
    noSession: '활성 세션 데이터가 없습니다.',
    staticLabel: '정적 오버헤드',
    stepWord: '단계',
    noAction: '→ 추가 조치 필요 없음.',
    resetSuffix: (m) => (m ? ` · ${formatCompactDuration('ko', m * 60)} 후 초기화` : ''),
    handoffAction: '컨텍스트 한도 임박: Smart Handoff로 새 세션을 시작하세요.',
    quotaLowAction: (pool, pct, m) =>
      `할당량 "${pool}" ${pct}% 남음${m ? ` (${formatCompactDuration('ko', m * 60)} 후 초기화)` : ''}: 모델/계정을 전환하거나 대기하세요.`,
    staticAction: (tok) => `정적 부하 ~${tok}/단계: 미사용 플러그인/MCP를 끄세요.`,
  },
  es: {
    offline: 'sin conexión',
    sessionWord: 'Sesión',
    scoreWord: 'puntaje',
    noSession: 'Sin datos de sesión activa.',
    staticLabel: 'Sobrecarga estática',
    stepWord: 'paso',
    noAction: '→ No se requiere acción.',
    resetSuffix: (m) => (m ? ` · reinicio ${formatCompactDuration('es', m * 60)}` : ''),
    handoffAction: 'Contexto cerca del límite: inicia una sesión nueva con Smart Handoff.',
    quotaLowAction: (pool, pct, m) =>
      `Cuota "${pool}" al ${pct}%${m ? ` (reinicia en ${formatCompactDuration('es', m * 60)})` : ''}: cambia de modelo/cuenta o espera.`,
    staticAction: (tok) => `Sobrecarga estática ~${tok}/paso: desactiva plugins/MCP sin uso.`,
  },
};

export function getDigestStrings(lang) {
  return pick(DIGEST_MESSAGES, lang);
}

const EXPORTER_MESSAGES = {
  vi: {
    primaryModel: 'Model chính',
    optimumScore: 'Điểm tối ưu',
    totalCost: 'Tổng chi phí',
    cacheSaved: 'Tiết kiệm nhờ Cache',
    speedLatency: 'Tốc độ & Độ trễ',
    modelsHeading: 'Thống kê theo Model',
    stepsHeading: 'Chi tiết từng bước',
  },
  en: {
    primaryModel: 'Primary Model',
    optimumScore: 'Optimum Score',
    totalCost: 'Total Cost',
    cacheSaved: 'Cache Saved',
    speedLatency: 'Speed & Latency',
    modelsHeading: 'Models',
    stepsHeading: 'Steps',
  },
  zh: {
    primaryModel: '主要模型',
    optimumScore: '优化评分',
    totalCost: '总成本',
    cacheSaved: '缓存节省',
    speedLatency: '速度与延迟',
    modelsHeading: '模型统计',
    stepsHeading: '步骤明细',
  },
  ja: {
    primaryModel: '主要モデル',
    optimumScore: '最適スコア',
    totalCost: '合計コスト',
    cacheSaved: 'キャッシュ節約',
    speedLatency: '速度・レイテンシ',
    modelsHeading: 'モデル別統計',
    stepsHeading: 'ステップ詳細',
  },
  ko: {
    primaryModel: '기본 모델',
    optimumScore: '최적화 점수',
    totalCost: '총 비용',
    cacheSaved: '캐시 절감',
    speedLatency: '속도 및 지연시간',
    modelsHeading: '모델별 통계',
    stepsHeading: '단계별 내역',
  },
  es: {
    primaryModel: 'Modelo principal',
    optimumScore: 'Puntaje óptimo',
    totalCost: 'Costo total',
    cacheSaved: 'Ahorro por caché',
    speedLatency: 'Velocidad y latencia',
    modelsHeading: 'Modelos',
    stepsHeading: 'Pasos',
  },
};

export function getExporterStrings(lang) {
  return pick(EXPORTER_MESSAGES, lang);
}

const FORECAST_BUDGET_MESSAGES = {
  vi: {
    periodDaily: 'ngày',
    periodMonthly: 'tháng',
    window5h: '5 giờ',
    windowWeekly: 'tuần',
    quotaExhausted: ({ pool, win, reset }) =>
      `Quota ${pool} (${win}) đã cạn 0%${reset ? ` · chờ reset sau ${reset}` : ''}.`,
    quotaBurnAlert: ({ pool, win, eta, ahead, rate }) =>
      `Dự báo ${pool} (${win}) cạn sau ~${eta}, sớm hơn mốc reset ${ahead} (${rate}%/giờ).`,
    switchModelHint: ({ suggested, savingsPct, altPool, altPct }) =>
      `Gợi ý: chuyển sang ${suggested} (tiết kiệm ~${savingsPct}% chi phí)${altPool ? ` hoặc dùng pool ${altPool} (còn ${altPct}%)` : ''}.`,
    budgetExceeded: ({ periodLabel, spent, budget, pct }) =>
      `Đã vượt ngân sách ${periodLabel}: ${spent} / ${budget} (${pct}%).`,
    budgetWarn: ({ periodLabel, spent, budget, pct }) =>
      `Ngân sách ${periodLabel} đã dùng ${pct}%: ${spent} / ${budget}.`,
    budgetDigestLine: ({ periodLabel, spent, budget, pct }) =>
      `Ngân sách ${periodLabel}: ${spent}/${budget} (${pct}%)`,
  },
  en: {
    periodDaily: 'daily',
    periodMonthly: 'monthly',
    window5h: '5h',
    windowWeekly: 'weekly',
    quotaExhausted: ({ pool, win, reset }) =>
      `${pool} (${win}) quota exhausted at 0%${reset ? ` · resets in ${reset}` : ''}.`,
    quotaBurnAlert: ({ pool, win, eta, ahead, rate }) =>
      `${pool} (${win}) projected to exhaust in ~${eta}, ${ahead} before reset (${rate}%/h).`,
    switchModelHint: ({ suggested, savingsPct, altPool, altPct }) =>
      `Tip: switch to ${suggested} (~${savingsPct}% lower cost)${altPool ? ` or use ${altPool} (${altPct}% left)` : ''}.`,
    budgetExceeded: ({ periodLabel, spent, budget, pct }) =>
      `${periodLabel.charAt(0).toUpperCase() + periodLabel.slice(1)} budget exceeded: ${spent} / ${budget} (${pct}%).`,
    budgetWarn: ({ periodLabel, spent, budget, pct }) =>
      `${periodLabel.charAt(0).toUpperCase() + periodLabel.slice(1)} budget at ${pct}%: ${spent} / ${budget}.`,
    budgetDigestLine: ({ periodLabel, spent, budget, pct }) =>
      `Budget (${periodLabel}): ${spent}/${budget} (${pct}%)`,
  },
  zh: {
    periodDaily: '每日',
    periodMonthly: '每月',
    window5h: '5小时',
    windowWeekly: '每周',
    quotaExhausted: ({ pool, win, reset }) =>
      `${pool}（${win}）配额已耗尽（0%）${reset ? ` · ${reset}后重置` : ''}。`,
    quotaBurnAlert: ({ pool, win, eta, ahead, rate }) =>
      `预计 ${pool}（${win}）将在约 ${eta} 后耗尽，比重置早 ${ahead}（${rate}%/小时）。`,
    switchModelHint: ({ suggested, savingsPct, altPool, altPct }) =>
      `建议：改用 ${suggested}（可省约 ${savingsPct}% 费用）${altPool ? `，或切换至 ${altPool}（剩余 ${altPct}%）` : ''}。`,
    budgetExceeded: ({ periodLabel, spent, budget, pct }) =>
      `已超出${periodLabel}预算：${spent} / ${budget}（${pct}%）。`,
    budgetWarn: ({ periodLabel, spent, budget, pct }) =>
      `${periodLabel}预算已使用 ${pct}%：${spent} / ${budget}。`,
    budgetDigestLine: ({ periodLabel, spent, budget, pct }) =>
      `${periodLabel}预算: ${spent}/${budget} (${pct}%)`,
  },
  ja: {
    periodDaily: '日次',
    periodMonthly: '月次',
    window5h: '5時間',
    windowWeekly: '週間',
    quotaExhausted: ({ pool, win, reset }) =>
      `${pool}（${win}）クォータが 0% に達しました${reset ? ` · ${reset}後リセット` : ''}。`,
    quotaBurnAlert: ({ pool, win, eta, ahead, rate }) =>
      `${pool}（${win}）は約 ${eta} 後に枯渇予測（リセットより ${ahead} 早い · ${rate}%/時）。`,
    switchModelHint: ({ suggested, savingsPct, altPool, altPct }) =>
      `提案: ${suggested} へ切替（約 ${savingsPct}% 節約）${altPool ? `、または ${altPool}（残 ${altPct}%）を利用` : ''}。`,
    budgetExceeded: ({ periodLabel, spent, budget, pct }) =>
      `${periodLabel}予算を超過しました: ${spent} / ${budget}（${pct}%）。`,
    budgetWarn: ({ periodLabel, spent, budget, pct }) =>
      `${periodLabel}予算を ${pct}% 使用中: ${spent} / ${budget}。`,
    budgetDigestLine: ({ periodLabel, spent, budget, pct }) =>
      `${periodLabel}予算: ${spent}/${budget} (${pct}%)`,
  },
  ko: {
    periodDaily: '일간',
    periodMonthly: '월간',
    window5h: '5시간',
    windowWeekly: '주간',
    quotaExhausted: ({ pool, win, reset }) =>
      `${pool}(${win}) 할당량이 0%로 소진되었습니다${reset ? ` · ${reset} 후 초기화` : ''}.`,
    quotaBurnAlert: ({ pool, win, eta, ahead, rate }) =>
      `${pool}(${win}) 약 ${eta} 후 소진 예상(초기화보다 ${ahead} 빠름 · ${rate}%/시간).`,
    switchModelHint: ({ suggested, savingsPct, altPool, altPct }) =>
      `팁: ${suggested}로 전환(약 ${savingsPct}% 절감)${altPool ? ` 또는 ${altPool}(${altPct}% 남음) 사용` : ''}.`,
    budgetExceeded: ({ periodLabel, spent, budget, pct }) =>
      `${periodLabel} 예산을 초과했습니다: ${spent} / ${budget} (${pct}%).`,
    budgetWarn: ({ periodLabel, spent, budget, pct }) =>
      `${periodLabel} 예산 ${pct}% 사용: ${spent} / ${budget}.`,
    budgetDigestLine: ({ periodLabel, spent, budget, pct }) =>
      `${periodLabel} 예산: ${spent}/${budget} (${pct}%)`,
  },
  es: {
    periodDaily: 'diario',
    periodMonthly: 'mensual',
    window5h: '5h',
    windowWeekly: 'semanal',
    quotaExhausted: ({ pool, win, reset }) =>
      `Cuota ${pool} (${win}) agotada al 0%${reset ? ` · reinicia en ${reset}` : ''}.`,
    quotaBurnAlert: ({ pool, win, eta, ahead, rate }) =>
      `${pool} (${win}) se agotaría en ~${eta}, ${ahead} antes del reinicio (${rate}%/h).`,
    switchModelHint: ({ suggested, savingsPct, altPool, altPct }) =>
      `Sugerencia: cambia a ${suggested} (~${savingsPct}% menos costo)${altPool ? ` o usa ${altPool} (${altPct}% disp.)` : ''}.`,
    budgetExceeded: ({ periodLabel, spent, budget, pct }) =>
      `Presupuesto ${periodLabel} excedido: ${spent} / ${budget} (${pct}%).`,
    budgetWarn: ({ periodLabel, spent, budget, pct }) =>
      `Presupuesto ${periodLabel} al ${pct}%: ${spent} / ${budget}.`,
    budgetDigestLine: ({ periodLabel, spent, budget, pct }) =>
      `Presupuesto ${periodLabel}: ${spent}/${budget} (${pct}%)`,
  },
};

export function getForecastBudgetStrings(lang) {
  return pick(FORECAST_BUDGET_MESSAGES, lang);
}
