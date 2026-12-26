// 套餐与限制：所有额度只在这里定义，业务代码只问 limitsFor(user) / can(user, feature)。
// 对用户只展示「免费 / 会员」两档；具体数字是后台防滥用用的，不在界面上列出。
const MB = 1024 * 1024;

export const PLANS = {
  free: {
    name: '免费版',
    maxApps: 20,
    maxKvBytes: 1 * MB,          // 每个小应用的数据上限
    fetchPerDay: 500,            // 小应用联网转发次数 / 天
    fetchBytesPerDay: 50 * MB,   // 小应用联网转发流量 / 天
    aiTokensPerDay: 200000,      // 云端 AI 做小应用的模型用量 / 天（约 10 个小应用）
    features: { relay: false, serverRun: false, share: false },
  },
  member: {
    name: '会员',
    maxApps: 200,                // 对外说「不限」，内部防滥用上限
    maxKvBytes: 5 * MB,
    fetchPerDay: 5000,
    fetchBytesPerDay: 500 * MB,
    aiTokensPerDay: 2000000,
    features: { relay: true, serverRun: false, share: false }, // serverRun / share 功能上线后再打开
  },
};

// 测试用：PB_PLAN_OVERRIDES='{"free":{"maxApps":5}}' 覆盖部分额度
if (process.env.PB_PLAN_OVERRIDES) {
  for (const [plan, patch] of Object.entries(JSON.parse(process.env.PB_PLAN_OVERRIDES))) Object.assign(PLANS[plan], patch);
}

// 会员到期自动回到免费版
export function planOf(user) {
  return user?.plan === 'member' && (!user.planExpiresAt || user.planExpiresAt > Date.now()) ? 'member' : 'free';
}

export const limitsFor = (user) => PLANS[planOf(user)];
export const can = (user, feature) => !!limitsFor(user).features[feature];
