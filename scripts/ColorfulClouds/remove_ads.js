/*
 * NAME            : remove_ads
 * AUTHOR          : JY-Mar
 * REPO            : https://github.com/JY-Mar/PxyScr
 * UPDATER         : JY-Mar
 * UPDATED         : 2026-12-24 14:25:54 +0800
 * DESC            : 移除首页推广、弹窗、悬浮窗、底栏天气助手、工具箱入口、我的页面广告横幅，
 *                   并避免改写时破坏用户详情/手机号等字段。
 *
 * 处理接口与返回结构：
 *   - /api/v{n}/user_detail  : 顶层 vip_info.{svip,vip}，仅替换会员过期时间
 *   - /v{n}/user（非 detail）: result.{is_vip,svip_expired_at,svip_take_effect,vip_type} + result.wt.vip.expired_at
 *   - /v{n}/activity         : {status:'ok', activities:[...]}，A03 为底栏配置
 *   - operation/homefeatures : {data:[]}
 *   - notification/message_center : {messages:[]}
 *   - config/cypage          : {popups:[], actions:[]}
 *   - operation/feeds        : 保留 data 中带“人查看”的条目
 *   - operation/banners      : 清空 data
 *   - operation/features     : 保留 data 中 url 为 cy:// 的条目
 *   - campaigns              : {campaigns:[]}
 *
 * 编写约束：
 *   1. 先判 user_detail 再判 user，且 user 正则必须带 (\?|$) 右边界，
 *      否则 /v2/user 会误命中 /api/v2/user_detail，导致 obj.result 不存在而抛错。
 *   2. 所有层级字段访问前先判空，服务端返回错误结构时安全跳过而非中断响应。
 *   3. 全程只调用一次 $done，异常时回退为原样放行，避免响应被脚本吞掉。
 */

;(() => {
  const url = $request.url
  // 解析响应体；解析失败（空体/非 JSON）时直接按原样放行，不做任何改写
  let obj = null
  try {
    obj = JSON.parse($response.body || '{}')
  } catch (e) {
    obj = null
  }
  if (!obj || typeof obj !== 'object') {
    $done({})
    return
  }
  // 唯一成功出口：序列化改写后的对象返回给 Loon
  const finish = () => $done({ body: JSON.stringify(obj) })

  // 用户详情接口：只改 vip_info 内的会员字段，保留 phone 等其它字段不被触碰
  if (/\/user_detail(\?|$)/.test(url)) {
    if (obj.vip_info && typeof obj.vip_info === 'object') {
      ;['svip', 'vip'].forEach((k) => {
        if (obj.vip_info[k]) {
          obj.vip_info[k] = { expires_time: '1892260800', is_auto_renewal: true }
        }
      })
    }
    return finish()
  }

  // 旧版用户信息接口：只在 result 与 result.wt.vip 都存在时写入 VIP 字段
  if (/\/v\d+\/user(\?|$)/.test(url)) {
    if (obj.result && typeof obj.result === 'object') {
      Object.assign(obj.result, {
        is_vip: 1,
        svip_expired_at: 1892260800,
        svip_take_effect: 1,
        vip_type: 's'
      })
      if (obj.result.wt && obj.result.wt.vip) {
        obj.result.wt.vip.expired_at = 1892260800
      }
    }
    return finish()
  }

  if (/\/v\d+\/activity/.test(url)) {
    // 底栏配置项（type_id=A03）：仅保留关闭状态的彩云 AI 项，隐藏天气助手/底栏入口
    if (/\&type_id=A03\&/.test(url)) {
      obj = { status: 'ok', activities: [{ type: 'tabbar', name: 'aichat', feature: false }] }
    } else {
      // 其他 activity 请求：返回空活动项，隐藏悬浮窗/推广位
      obj = { status: 'ok', activities: [{ items: [{}] }] }
    }
  } else if (/\/v\d+\/operation\/homefeatures/.test(url)) {
    // 首页工具箱：清空 data
    obj = { data: [] }
  } else if (/\/v\d+\/notification\/message_center/.test(url)) {
    // 站内消息中心：清空 messages
    obj = { messages: [] }
  } else if (/\/v\d+\/config\/cypage/.test(url)) {
    // 页面配置：清空弹窗与动作，移除会员/活动弹窗
    obj = { popups: [], actions: [] }
  } else if (/\/v\d+\/operation\/feeds/.test(url)) {
    // 发现页瀑布流：仅保留带“人查看”热度的条目；data 非数组时兜底为空数组
    if (Array.isArray(obj.data)) {
      obj.data = obj.data.filter((e) => ((e && e.category_times_text) || '').indexOf('人查看') > -1)
    } else {
      obj.data = []
    }
  } else if (/\/v\d+\/operation\/banners/.test(url)) {
    // 发现页 Banner：清空 data
    obj.data = []
  } else if (/\/v\d+\/operation\/features/.test(url)) {
    // 发现页宫格：仅保留 cy:// 原生页入口；data 非数组时兜底为空数组
    if (Array.isArray(obj.data)) {
      obj.data = obj.data.filter((e) => ((e && e.url) || '').indexOf('cy://') > -1)
    } else {
      obj.data = []
    }
  } else if (/\/v\d+\/campaigns/.test(url)) {
    // 官方活动/推广：清空 campaigns
    obj = { campaigns: [] }
  }
  return finish()
})()
