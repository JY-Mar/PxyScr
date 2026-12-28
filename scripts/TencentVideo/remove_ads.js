/*
 * NAME            : remove_ads
 * AUTHOR          : JY-Mar
 * REPO            : https://github.com/JY-Mar/PxyScr
 * UPDATER         : JY-Mar
 * UPDATED         : 2026-12-28 16:59:51 +0800
 * DESC            : 腾讯视频去广告
 */

/**
 * 腾讯视频 iOS 去广告 · Loon 响应脚本
 *
 * 适配接口：
 *
 * 1) https://svv.video.qq.com/batchvinfo  （POST，批量取视频信息，JSON）
 *    https://svv.video.qq.com/getvinfo    （单条视频信息，JSON）
 *    响应结构：{ responses: { <cacheKey>: { video_info: "<JSON 字符串>", ... } } }
 *      或：    { vl: { vi: [ ... ] }, ... }
 *    video_info.vl.vi[i] 中的广告字段：
 *      - ad       : { adsid, adpinfo, adsize }  贴片/中插广告（adpinfo 里带 ad_vid、ad_time、ad_dura）
 *      - dotinfo  : "{\"dot\":[{...ad_material_id...}]}"  进度条/看点广告点位
 *      - adpass   : Base64(JSON)  bannerPassInfo.noBanner / adCookie / adReportParams
 *    处理：删除 ad、清空 dotinfo、把 adpass 中 noBanner 置 true 并清空 adCookie / adReportParams。
 *
 * 2) https://iacc.qq.com/  （POST，腾讯广告 SDK 配置下发）
 *    响应体 = 51 字节二进制头 + JSON 配置 + 8 字节尾（头里带长度字段，故必须「等长改写」）。
 *    处理：把 splashConfig.splashAdClose 置 true、enableHotLaunchSplashAd 置 false、
 *          pendantAdConfig.openStatus 置 false、showTimesPerDay 置 0、
 *          feedAdConfig.enableFilterCachedFeedsAd 置 true（过滤本地缓存的首页信息流广告）；
 *          所有替换均为 ASCII，替换后通过补空格把 JSON 段字节长度对齐回原值，保证外层长度字段仍然自洽。
 *
 * 3) https://i.video.qq.com/  （POST，trpc protobuf，HTTP/2 单路径 /，按响应体识别业务）
 *    响应体 = 16 字节头（09 30 + 6 字节大端总长度 + 8 字节其他） + protobuf 负载。
 *    广告载体（均为 google.protobuf.Any，type_url 以 type.googleapis.com/com.tencent.qqlive.protocol.pb. 开头）：
 *      - AdFeedInfo / AdFocusPoster / AdFeedImagePoster / AdFeedVideoPoster
 *          ：MVLPageService/getMVLPage 首页、频道页里的焦点图广告、信息流视频/图文卡片广告；
 *            （首页模块列表里独占一个 Module 项；频道页焦点图轮播 blocks 里是 ad_block_N 项）
 *      - InnerAdCommonPromotionEventActivityList
 *          ：GetFloatActivity 浮窗弹窗（预约弹窗 ad.booking.popup / 通知开启弹窗 ad.pailian 等）；
 *      - LoadingConfig ：AccessPromotion 加载页/详情页贴片广告（ad.viploading）；
 *      - InnerAdPromotionEventList / InnerAdPullRefreshEventList / InnerAdPullRefreshExtraDisplayInfo
 *          ：首页下拉刷新广告（下拉页 banner）。
 *    处理：解析 protobuf 树，找到广告 Any 后，向上删除它所在的列表项（同一字段号 repeated）；
 *          若整条链路没有 repeated 兄弟（如 GetFloatActivity 的 root.f2={f1:1,f2:Any}），则删除根下承载广告的字段；
 *          随后自底向上重算所有父消息长度，并把 16 字节头里的总长度改写为新字节数。
 */

var TAG = '[TVAdBlock] ';

function log(msg) {
  try {
    console.log(TAG + msg);
  } catch (e) {}
}

function finish(result) {
  if (result) {
    $done(result);
  } else {
    $done({});
  }
}

/* ------------------------------------------------------------------ */
/* UTF-8 / Base64 工具（纯 JS 实现，不依赖运行时是否提供 atob/TextDecoder） */
/* ------------------------------------------------------------------ */

var B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
var B64_LOOKUP = null;

function b64ToBytes(str) {
  if (!B64_LOOKUP) {
    B64_LOOKUP = {};
    for (var i = 0; i < B64_CHARS.length; i++) {
      B64_LOOKUP[B64_CHARS.charAt(i)] = i;
    }
  }
  var clean = String(str).replace(/[^A-Za-z0-9+/]/g, '');
  var out = [];
  var i, len = clean.length;
  for (i = 0; i < len; i += 4) {
    var c0 = B64_LOOKUP[clean.charAt(i)];
    var c1 = B64_LOOKUP[clean.charAt(i + 1)];
    var c2 = (i + 2 < len) ? B64_LOOKUP[clean.charAt(i + 2)] : undefined;
    var c3 = (i + 3 < len) ? B64_LOOKUP[clean.charAt(i + 3)] : undefined;
    if (c0 === undefined || c1 === undefined) break;
    out.push(((c0 << 2) | (c1 >> 4)) & 0xff);
    if (c2 !== undefined) {
      out.push((((c1 & 15) << 4) | (c2 >> 2)) & 0xff);
      if (c3 !== undefined) {
        out.push((((c2 & 3) << 6) | c3) & 0xff);
      }
    }
  }
  return out;
}

function bytesToB64(bytes) {
  var out = '';
  var i, len = bytes.length, n;
  for (i = 0; i + 2 < len; i += 3) {
    n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64_CHARS.charAt((n >> 18) & 63) + B64_CHARS.charAt((n >> 12) & 63) + B64_CHARS.charAt((n >> 6) & 63) + B64_CHARS.charAt(n & 63);
  }
  var rem = len - i;
  if (rem === 1) {
    n = bytes[i] << 16;
    out += B64_CHARS.charAt((n >> 18) & 63) + B64_CHARS.charAt((n >> 12) & 63) + '==';
  } else if (rem === 2) {
    n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64_CHARS.charAt((n >> 18) & 63) + B64_CHARS.charAt((n >> 12) & 63) + B64_CHARS.charAt((n >> 6) & 63) + '=';
  }
  return out;
}

function utf8Decode(bytes) {
  var out = '';
  var i = 0, len = bytes.length, c, c2, c3, c4, cp;
  while (i < len) {
    c = bytes[i++];
    if (c < 0x80) {
      out += String.fromCharCode(c);
    } else if (c >= 0xc0 && c < 0xe0 && i < len) {
      c2 = bytes[i++];
      out += String.fromCharCode(((c & 0x1f) << 6) | (c2 & 0x3f));
    } else if (c >= 0xe0 && c < 0xf0 && i + 1 < len) {
      c2 = bytes[i++];
      c3 = bytes[i++];
      out += String.fromCharCode(((c & 0x0f) << 12) | ((c2 & 0x3f) << 6) | (c3 & 0x3f));
    } else if (c >= 0xf0 && c < 0xf8 && i + 2 < len) {
      c2 = bytes[i++];
      c3 = bytes[i++];
      c4 = bytes[i++];
      cp = ((c & 0x07) << 18) | ((c2 & 0x3f) << 12) | ((c3 & 0x3f) << 6) | (c4 & 0x3f);
      cp -= 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else {
      out += '\ufffd';
    }
  }
  return out;
}

function utf8EncodeToArray(str) {
  var out = [];
  var i, len = str.length, code, next, cp;
  for (i = 0; i < len; i++) {
    code = str.charCodeAt(i);
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
        i++;
        continue;
      }
      out.push(0xef, 0xbf, 0xbd);
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out.push(0xef, 0xbf, 0xbd);
    } else {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return out;
}

function b64DecodeUtf8(str) {
  return utf8Decode(b64ToBytes(str));
}

function b64EncodeUtf8(str) {
  return bytesToB64(utf8EncodeToArray(str));
}

/* ------------------------------------------------------------------ */
/* 一、svv.video.qq.com 播放信息：清理贴片/中插广告、广告点位、adpass      */
/* ------------------------------------------------------------------ */

/**
 * 改写单条 vi 的 adpass（Base64 JSON）：
 *  - bannerPassInfo.noBanner = true   （关闭 banner）
 *  - adReportParams = ''              （不再携带广告上报参数）
 *  - adCookie = ''                    （不再接受广告侧 Set-Cookie）
 * 其他字段（bannerPassInfo.sessionId / castAdType、hlsPassThrough、segmentTransAnchor）原样保留。
 * 返回新字符串；无需改动或解析失败时返回 null。
 */
function rewriteAdpass(adpass) {
  try {
    var raw = b64DecodeUtf8(adpass);
    var ap = JSON.parse(raw);
    if (!ap || typeof ap !== 'object') return null;
    var changed = false;

    if (!ap.bannerPassInfo || typeof ap.bannerPassInfo !== 'object') {
      ap.bannerPassInfo = { sessionId: '', noBanner: true, castAdType: 0 };
      changed = true;
    } else if (ap.bannerPassInfo.noBanner !== true) {
      ap.bannerPassInfo.noBanner = true;
      changed = true;
    }

    if (ap.adReportParams) {
      ap.adReportParams = '';
      changed = true;
    }
    if (ap.adCookie) {
      ap.adCookie = '';
      changed = true;
    }

    if (!changed) return null;
    return b64EncodeUtf8(JSON.stringify(ap));
  } catch (e) {
    return null;
  }
}

/**
 * 清理单条 vi 的广告字段，返回改动次数。
 */
function cleanVi(v) {
  var count = 0;
  if (!v || typeof v !== 'object') return 0;

  // 1) 贴片 / 中插广告：ad = { adsid, adpinfo, adsize }
  if (Object.prototype.hasOwnProperty.call(v, 'ad')) {
    delete v.ad;
    count++;
    // 防御：个别版本可能把广告字段平铺在 vi 层
    if (Object.prototype.hasOwnProperty.call(v, 'adpinfo')) delete v.adpinfo;
    if (Object.prototype.hasOwnProperty.call(v, 'adsid')) delete v.adsid;
    if (Object.prototype.hasOwnProperty.call(v, 'adsize')) delete v.adsize;
  }

  // 2) 进度条 / 看点广告点位（dot.type=2，带 ad_material_id / ad_media_id 等）
  if (typeof v.dotinfo === 'string' && v.dotinfo.length > 0) {
    v.dotinfo = '';
    count++;
  }

  // 3) adpass（banner 开关 / 广告 cookie / 广告上报参数）
  if (typeof v.adpass === 'string' && v.adpass.length > 0) {
    var newPass = rewriteAdpass(v.adpass);
    if (newPass !== null) {
      v.adpass = newPass;
      count++;
    }
  }
  return count;
}

/**
 * 清理一个 video_info 结构（{ vl: { vi: [...] } }），返回改动次数。
 * 递归查找整棵树里所有 { vl: { vi: [...] } } 节点：既覆盖 batchvinfo 的
 * responses.<key>.video_info、getvinfo 把 vl 放在顶层，也覆盖以后新增的嵌套结构。
 */
function cleanVideoInfo(vi, depth) {
  var count = 0;
  if (!vi || typeof vi !== 'object') return 0;
  if (typeof depth === 'number' && depth > 25) return 0;

  var vl = vi.vl;
  if (vl && typeof vl === 'object' && vl.vi && vl.vi.length) {
    for (var i = 0; i < vl.vi.length; i++) {
      count += cleanVi(vl.vi[i]);
    }
  }

  var nextDepth = (typeof depth === 'number' ? depth : 0) + 1;
  for (var k in vi) {
    if (!Object.prototype.hasOwnProperty.call(vi, k)) continue;
    var child = vi[k];
    if (child && typeof child === 'object') count += cleanVideoInfo(child, nextDepth);
  }
  return count;
}

/**
 * 把 $response.body（String 或 Uint8Array）统一成字符串；不支持的类型返回 null。
 */
function bodyToText(body) {
  if (typeof body === 'string') return body;
  if (body && typeof body.length === 'number') {
    // 理论上不会走到这里（该接口声明为文本模式），兜底解码
    var arr = [];
    for (var b = 0; b < body.length; b++) arr.push(body[b] & 0xff);
    return utf8Decode(arr);
  }
  return null;
}

function handleVinfo(body) {
  var text = bodyToText(body);
  if (text === null) return finish();

  var trimmed = text.replace(/^\s+/, '');
  if (trimmed.charAt(0) !== '{') return finish();

  var root;
  try {
    root = JSON.parse(text);
  } catch (e) {
    log('JSON 解析失败，跳过：' + e);
    return finish();
  }
  if (!root || typeof root !== 'object') return finish();

  var changed = 0;
  var rv, parsed, c, k;

  if (root.responses && typeof root.responses === 'object') {
    // batchvinfo：responses.<key>.video_info 是 JSON 字符串
    for (k in root.responses) {
      if (!Object.prototype.hasOwnProperty.call(root.responses, k)) continue;
      rv = root.responses[k];
      if (!rv || typeof rv !== 'object') continue;
      var videoInfo = rv.video_info;
      if (typeof videoInfo === 'string' && videoInfo.length > 0) {
        parsed = null;
        try {
          parsed = JSON.parse(videoInfo);
        } catch (e2) {
          continue;
        }
        c = cleanVideoInfo(parsed);
        if (c > 0) {
          rv.video_info = JSON.stringify(parsed);
          changed += c;
        }
      } else if (videoInfo && typeof videoInfo === 'object') {
        changed += cleanVideoInfo(videoInfo);
      }
    }
  }

  // getvinfo（单条）的 vl.vi 在 root 顶层；已清理过的 responses 再走一遍也不会重复生效（幂等）
  changed += cleanVideoInfo(root);

  if (changed > 0) {
    log('getvinfo 清理广告字段 ' + changed + ' 处');
    return finish({ body: JSON.stringify(root) });
  }
  return finish();
}

/* ------------------------------------------------------------------ */
/* 一·B、vv.video.qq.com/getvinfo（XML 版播放信息，真机播放链路也会走）    */
/* ------------------------------------------------------------------ */

/**
 * 处理 XML 版 vinfo（<root>…<vi>…</vi>…</root>）：
 *  - <ad>…</ad>           ：贴片/中插广告描述节点，整段移除
 *  - <dotinfo>…</dotinfo> ：进度条广告点位 JSON，清空内容
 *  - <adpass>…</adpass>   ：Base64(JSON)，关 banner、清 adCookie 与 adReportParams
 * 只做标签文本替换，其余 XML 原样保留。
 */
function handleVinfoXml(text) {
  var out = text;
  var changed = 0;

  out = out.replace(/<ad>[\s\S]*?<\/ad>/g, function () {
    changed++;
    return '';
  });

  out = out.replace(/<dotinfo>([\s\S]*?)<\/dotinfo>/g, function (m, inner) {
    if (!inner) return m;
    changed++;
    return '<dotinfo></dotinfo>';
  });

  out = out.replace(/<adpass>([\s\S]*?)<\/adpass>/g, function (m, inner) {
    var trimmed = inner.replace(/^\s+|\s+$/g, '');
    if (!trimmed) return m;
    var newPass = rewriteAdpass(trimmed);
    if (newPass === null) return m;
    changed++;
    return '<adpass>' + newPass + '</adpass>';
  });

  if (changed > 0) {
    log('getvinfo(XML) 清理广告字段 ' + changed + ' 处');
    return finish({ body: out });
  }
  return finish();
}

/* ------------------------------------------------------------------ */
/* 二、iacc.qq.com 广告 SDK 配置：等长改写关闭开屏 / 挂件广告              */
/* ------------------------------------------------------------------ */

function asciiBytes(str) {
  var out = [];
  for (var i = 0; i < str.length; i++) out.push(str.charCodeAt(i) & 0xff);
  return out;
}

/**
 * 把 $response.body（ArrayBuffer / Uint8Array / 普通数组 / 单字节字符串）统一成 Uint8Array。
 * 兼容个别运行时在 binary_body_mode 下仍给字符串的情况（仅当每个字符 <= 0xFF 时可无损还原）。
 */
function bodyToBytes(body) {
  var out, i, c;
  if (typeof ArrayBuffer !== 'undefined' && body instanceof ArrayBuffer) return new Uint8Array(body);
  if (typeof body === 'string') {
    out = new Uint8Array(body.length);
    for (i = 0; i < body.length; i++) {
      c = body.charCodeAt(i);
      if (c > 255) return null;
      out[i] = c;
    }
    return out;
  }
  if (body && typeof body.length === 'number') {
    out = new Uint8Array(body.length);
    for (i = 0; i < body.length; i++) out[i] = body[i] & 0xff;
    return out;
  }
  return null;
}

function hexHead(bytes, n) {
  var s = '', i, v;
  for (i = 0; i < bytes.length && i < n; i++) {
    v = bytes[i] & 0xff;
    s += (v < 16 ? '0' : '') + v.toString(16);
  }
  return s;
}

function indexOfBytes(haystack, needle, from) {
  var nlen = needle.length;
  var limit = haystack.length - nlen;
  var i, j;
  outer:
  for (i = from || 0; i <= limit; i++) {
    if (haystack[i] !== needle[0]) continue;
    for (j = 1; j < nlen; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

/**
 * 从 start（指向 '{'）开始扫描，返回 JSON 对象结束位置的下一个字节下标；失败返回 -1。
 */
function findJsonObjectEnd(bytes, start) {
  var depth = 0;
  var inStr = false;
  var escaped = false;
  var c;
  for (var i = start; i < bytes.length; i++) {
    c = bytes[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (c === 0x5c) { // backslash
        escaped = true;
      } else if (c === 0x22) { // quote
        inStr = false;
      }
      continue;
    }
    if (c === 0x22) {
      inStr = true;
    } else if (c === 0x7b || c === 0x5b) { // { [
      depth++;
    } else if (c === 0x7d || c === 0x5d) { // } ]
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function replaceAllLiteral(text, find, replace) {
  var out = '';
  var from = 0;
  var hits = 0;
  var idx;
  while ((idx = text.indexOf(find, from)) !== -1) {
    out += text.substring(from, idx) + replace;
    from = idx + find.length;
    hits++;
  }
  out += text.substring(from);
  return { text: out, hits: hits };
}

/**
 * 对该版本的 iacc 广告配置 JSON 做等长改写。
 * 返回新的 JSON 文本；条件不满足 / 长度无法对齐 / 解析校验失败时返回 null。
 */
function rewriteAdConfig(text) {
  var originalLength = text.length; // 此处比较的是 UTF-16 长度；因改动全为 ASCII，与 UTF-8 字节长度增量一致
  var work = text;
  var hitsTotal = 0;
  var r;

  // 1) 开屏广告总开关（false -> true）
  r = replaceAllLiteral(work, '"splashAdClose":false', '"splashAdClose":true');
  work = r.text; hitsTotal += r.hits;

  // 2) 热启动（后台返回）开屏广告（true -> false）
  r = replaceAllLiteral(work, '"enableHotLaunchSplashAd":true', '"enableHotLaunchSplashAd":false');
  work = r.text; hitsTotal += r.hits;

  // 3) 挂件广告：关闭 + 展示次数归零（顺带抵消第 2 项增加的长度）
  r = replaceAllLiteral(work, '"openStatus":true,"showTimesPerDay":999999', '"openStatus":false,"showTimesPerDay":0');
  work = r.text; hitsTotal += r.hits;

  // 4) 过滤本地缓存的首页信息流广告卡片（false -> true）
  r = replaceAllLiteral(work, '"enableFilterCachedFeedsAd":false', '"enableFilterCachedFeedsAd":true');
  work = r.text; hitsTotal += r.hits;

  // 一项都没命中：可能是新版配置结构，直接放行，绝不乱改
  if (hitsTotal === 0) return null;

  // 等长对齐：改动后变短则在最外层 '}' 前补空格；变长则放弃
  var diff = originalLength - work.length;
  if (diff < 0) return null;
  if (diff > 0) {
    var lastBrace = work.lastIndexOf('}');
    if (lastBrace < 0) return null;
    var pad = '';
    for (var i = 0; i < diff; i++) pad += ' ';
    work = work.substring(0, lastBrace) + pad + work.substring(lastBrace);
  }
  if (work.length !== originalLength) return null;

  // 逗号/花括号前的空格是合法 JSON 空白，这里再做一次解析校验
  try {
    var obj = JSON.parse(work);
    if (!obj || typeof obj !== 'object') return null;
  } catch (e) {
    return null;
  }
  return work;
}

function handleIacc(body) {
  // 需要拿到二进制 Body（插件中已配置 binary_body_mode=true），否则前缀/后缀里的非 UTF-8 字节无法原样回写
  var bytes = bodyToBytes(body);
  if (!bytes) {
    log('iacc 响应不是二进制 Body（实际类型 ' + (typeof body) + '），请确认插件已设置 binary_body_mode=true');
    return finish();
  }
  var marker = asciiBytes('{"appConfig"');
  var start = indexOfBytes(bytes, marker, 0);
  if (start < 0) {
    log('iacc 响应未含 appConfig 标记，放行 len=' + bytes.length + ' head=' + hexHead(bytes, 8));
    return finish(); // 不是广告配置响应（iacc 还承载其他 protobuf 接口），原样放行
  }

  var end = findJsonObjectEnd(bytes, start);
  if (end < 0) return finish();

  var jsonLen = end - start;
  var jsonBytes = [];
  for (var i = start; i < end; i++) jsonBytes.push(bytes[i] & 0xff);

  var text = utf8Decode(jsonBytes);
  if (text.length !== jsonBytes.length) {
    // iacc 这份配置里原本就有多字节字符；确认一下确实是 UTF-8，避免误解码
    var recheck = utf8EncodeToArray(text);
    if (recheck.length !== jsonBytes.length) return finish();
  }

  var newText = rewriteAdConfig(text);
  if (newText === null || newText === text) return finish();

  var newJsonBytes = utf8EncodeToArray(newText);
  if (newJsonBytes.length !== jsonLen) {
    log('iacc 配置改写后字节长度不一致，放弃改写（原 ' + jsonLen + '，新 ' + newJsonBytes.length + '）');
    return finish();
  }

  var out = new Uint8Array(bytes.length);
  var p = 0;
  for (i = 0; i < start; i++) out[p++] = bytes[i] & 0xff;
  for (i = 0; i < newJsonBytes.length; i++) out[p++] = newJsonBytes[i];
  for (i = end; i < bytes.length; i++) out[p++] = bytes[i] & 0xff;

  log('iacc 广告配置已改写：关闭开屏/挂件/缓存信息流广告（JSON ' + jsonLen + ' 字节，等长）');
  return finish({ body: out });
}

/* ------------------------------------------------------------------ */
/* 三、i.video.qq.com trpc protobuf：剔除首页/频道页信息流与焦点图广告、 */
/*     浮窗弹窗（预约 / 通知开启）、加载页贴片广告、下拉刷新广告          */
/* ------------------------------------------------------------------ */

var IV_TYPE_PREFIX = 'type.googleapis.com/com.tencent.qqlive.protocol.pb.';
var IV_AD_TYPES = {
  AdFeedInfo: 1,
  AdFocusPoster: 1,
  AdFeedImagePoster: 1,
  AdFeedVideoPoster: 1,
  LoadingConfig: 1,
  InnerAdCommonPromotionEventActivityList: 1,
  InnerAdPromotionEventList: 1,
  InnerAdPullRefreshEventList: 1,
  InnerAdPullRefreshExtraDisplayInfo: 1
};

function bytesToAscii(bytes, start, end) {
  var s = '';
  for (var i = start; i < end; i++) s += String.fromCharCode(bytes[i] & 0xff);
  return s;
}

/**
 * 快速预判：响应体里是否出现任一广告 Any 的 type_url。
 * 不命中（绝大多数 i.video 接口）直接放行，不进入 protobuf 解析。
 */
function hasIvAdType(bytes) {
  var needle = asciiBytes(IV_TYPE_PREFIX);
  var from = 0, idx, p, ch, s, name, len = bytes.length;
  while ((idx = indexOfBytes(bytes, needle, from)) >= 0) {
    p = idx + needle.length;
    s = '';
    while (p < len && s.length < 64) {
      ch = bytes[p] & 0xff;
      if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch === 95 || ch === 46) {
        s += String.fromCharCode(ch);
        p++;
      } else {
        break;
      }
    }
    name = s.split('.').pop();
    if (Object.prototype.hasOwnProperty.call(IV_AD_TYPES, name)) return true;
    from = idx + needle.length;
  }
  return false;
}

function pbReadVarint(b, p, end) {
  var val = 0, mul = 1, c, steps = 0;
  while (p < end) {
    c = b[p++] & 0xff;
    val += (c & 0x7f) * mul;
    if ((c & 0x80) === 0) return { value: val, next: p };
    mul *= 128;
    if (++steps > 9) return null;
  }
  return null;
}

function pbWriteVarint(out, v) {
  while (v >= 128) {
    out.push((v % 128) + 128);
    v = Math.floor(v / 128);
  }
  out.push(v);
}

/**
 * 把 [start, end) 当作 protobuf 消息解析成树；任一处不合法即返回 null（调用方视为不透明二进制叶子）。
 * node.fields[i] = { fn, wt, pos, end, ds?, de?, sub?, drop? }
 */
function pbParseNode(b, start, end, depth, budget) {
  if (depth > 40 || budget.n > 300000) return null;
  budget.n++;
  var node = { s: start, e: end, fields: [], parent: null, pfield: null, changed: false };
  var p = start, t, tag, fn, wt, fpos, f, v, l, sub;
  while (p < end) {
    fpos = p;
    t = pbReadVarint(b, p, end);
    if (!t) return null;
    tag = t.value;
    fn = Math.floor(tag / 8);
    wt = tag % 8;
    p = t.next;
    if (fn <= 0 || wt === 6 || wt === 7) return null;
    f = { fn: fn, wt: wt, pos: fpos };
    if (wt === 0) {
      v = pbReadVarint(b, p, end);
      if (!v) return null;
      p = v.next;
    } else if (wt === 1) {
      if (p + 8 > end) return null;
      p += 8;
    } else if (wt === 5) {
      if (p + 4 > end) return null;
      p += 4;
    } else if (wt === 2) {
      l = pbReadVarint(b, p, end);
      if (!l) return null;
      if (l.value < 0 || l.next + l.value > end) return null;
      f.ds = l.next;
      f.de = l.next + l.value;
      if (l.value > 1) {
        sub = pbParseNode(b, f.ds, f.de, depth + 1, budget);
        if (sub) {
          sub.parent = node;
          sub.pfield = f;
          f.sub = sub;
        }
      }
      p = f.de;
    } else {
      return null;
    }
    f.end = p;
    node.fields.push(f);
    if (node.fields.length > 150000) return null;
  }
  if (p !== end) return null;
  return node;
}

/**
 * 收集所有 type_url 为广告类型的 Any 包装消息（type_url 是 Any 的第 1 个字段）。
 */
function ivCollectAdAnys(node, out, depth, b) {
  if (!node || depth > 40) return;
  var f0 = node.fields[0], i, f, full, name, len;
  if (f0 && f0.fn === 1 && f0.wt === 2 && !f0.sub) {
    len = f0.de - f0.ds;
    if (len > IV_TYPE_PREFIX.length && len < 140) {
      full = bytesToAscii(b, f0.ds, f0.de);
      if (full.indexOf(IV_TYPE_PREFIX) === 0 && full.length > IV_TYPE_PREFIX.length) {
        name = full.substring(IV_TYPE_PREFIX.length).split('.')[0];
        if (Object.prototype.hasOwnProperty.call(IV_AD_TYPES, name)) out.push(node);
      }
    }
  }
  for (i = 0; i < node.fields.length; i++) {
    f = node.fields[i];
    if (f.sub) ivCollectAdAnys(f.sub, out, depth + 1, b);
  }
}

function pbCountField(node, fn, wt) {
  var c = 0;
  for (var i = 0; i < node.fields.length; i++) {
    if (node.fields[i].fn === fn && node.fields[i].wt === wt) c++;
  }
  return c;
}

function pbMarkDrop(parentNode, field) {
  if (!parentNode || !field || field.drop) return false;
  field.drop = true;
  var p = parentNode;
  while (p) {
    p.changed = true;
    p = p.parent;
  }
  return true;
}

function pbIsUnder(node, targets) {
  var p = node, i;
  while (p) {
    for (i = 0; i < targets.length; i++) {
      if (targets[i] === p) return true;
    }
    p = p.parent;
  }
  return false;
}

/**
 * 序列化（仅在子树 changed 时重编码；未改动的字段直接切片原字节）。
 */
function pbSerialize(node, b) {
  if (!node.changed) return b.subarray(node.s, node.e);
  var chunks = [], total = 0, i, j, f, part, tmp, out, p = 0, c;
  for (i = 0; i < node.fields.length; i++) {
    f = node.fields[i];
    if (f.drop) continue;
    if (f.wt === 2 && f.sub && f.sub.changed) {
      part = pbSerialize(f.sub, b);
      tmp = [];
      pbWriteVarint(tmp, f.fn * 8 + 2);
      pbWriteVarint(tmp, part.length);
      chunks.push(tmp);
      total += tmp.length;
      chunks.push(part);
      total += part.length;
    } else {
      part = b.subarray(f.pos, f.end);
      chunks.push(part);
      total += part.length;
    }
  }
  out = new Uint8Array(total);
  for (i = 0; i < chunks.length; i++) {
    c = chunks[i];
    for (j = 0; j < c.length; j++) out[p++] = c[j] & 0xff;
  }
  return out;
}

/**
 * 改写 i.video.qq.com 的 protobuf 响应体；无需改动 / 无法安全改写时返回 null。
 */
function transformIVideoBytes(b) {
  var len = b.length, off, root = null, anyAds = [], node, budget, i;
  if (len < 24) return null;

  // 优先按 16 字节头定位负载：09 30 + 6 字节大端总长度 + 8 字节其他
  var hdrLen = -1;
  if ((b[0] & 0xff) === 0x09 && (b[1] & 0xff) === 0x30) {
    hdrLen = 0;
    for (i = 2; i <= 7; i++) hdrLen = hdrLen * 256 + (b[i] & 0xff);
  }
  if (hdrLen === len && len > 16) {
    budget = { n: 0 };
    node = pbParseNode(b, 16, len, 0, budget);
    if (node && node.fields.length) {
      anyAds = [];
      ivCollectAdAnys(node, anyAds, 0, b);
      if (anyAds.length) root = node;
    }
  }
  if (!root) {
    // 兜底：未知封装时从 0..32 尝试对齐（不会用于 09 30 头已匹配的响应）
    for (off = 0; off <= 32 && off < len; off++) {
      if (hdrLen === len && off === 16) continue;
      budget = { n: 0 };
      node = pbParseNode(b, off, len, 0, budget);
      if (!node || !node.fields.length) continue;
      anyAds = [];
      ivCollectAdAnys(node, anyAds, 0, b);
      if (anyAds.length) {
        root = node;
        break;
      }
    }
  }
  if (!root || !anyAds.length) return null;

  var targets = [];
  for (i = 0; i < anyAds.length; i++) {
    var adNode = anyAds[i];
    if (pbIsUnder(adNode, targets)) continue;
    var cur = adNode, topChild = null;
    while (cur.parent) {
      topChild = cur;
      var parent = cur.parent;
      var pf = cur.pfield;
      if (pf && pbCountField(parent, pf.fn, pf.wt) >= 2) break;
      cur = parent;
    }
    if (cur.parent && cur.pfield) {
      if (pbMarkDrop(cur.parent, cur.pfield)) targets.push(cur);
    } else if (topChild && topChild.parent && topChild.pfield) {
      // 整条链路没有 repeated 兄弟（如浮窗弹窗 root.f2={f1:1, f2:Any}）：删掉根下承载广告的字段
      if (pbMarkDrop(topChild.parent, topChild.pfield)) targets.push(topChild);
    }
  }
  if (!targets.length || !root.changed) return null;

  var newPayload = pbSerialize(root, b);
  var prefixLen = root.s;
  if (prefixLen === 0) return newPayload;
  if (prefixLen < 8 || prefixLen > 32) return null;

  // 16 字节头：bytes[2..7] 为 6 字节大端「响应总长度」；确认符合该封装后再改写，否则宁可不改
  var origLenField = 0;
  for (i = 2; i <= 7; i++) origLenField = origLenField * 256 + (b[i] & 0xff);
  if (origLenField !== len) return null;

  var out = new Uint8Array(prefixLen + newPayload.length);
  for (i = 0; i < prefixLen; i++) out[i] = b[i] & 0xff;
  for (i = 0; i < newPayload.length; i++) out[prefixLen + i] = newPayload[i] & 0xff;
  var nl = out.length;
  for (i = 7; i >= 2; i--) {
    out[i] = nl % 256;
    nl = Math.floor(nl / 256);
  }
  if (nl !== 0) return null;
  return out;
}

function handleIVideo(body) {
  var bytes = bodyToBytes(body);
  if (!bytes) {
    log('i.video 响应不是二进制 Body（实际类型 ' + (typeof body) + '），请确认插件已设置 binary_body_mode=true');
    return finish();
  }
  if (bytes.length < 24) {
    log('i.video 响应过短，放行 len=' + bytes.length);
    return finish();
  }
  // 仍为 gzip（运行时未解压）时无法处理，直接放行
  if ((bytes[0] & 0xff) === 0x1f && (bytes[1] & 0xff) === 0x8b && (bytes[2] & 0xff) === 0x08) {
    log('i.video 响应仍为 gzip 压缩体，跳过 len=' + bytes.length + ' head=' + hexHead(bytes, 8));
    return finish();
  }
  if (!hasIvAdType(bytes)) {
    log('i.video 响应无广告 Any，放行 len=' + bytes.length + ' head=' + hexHead(bytes, 8));
    return finish();
  }

  var newBytes = transformIVideoBytes(bytes);
  if (!newBytes) {
    log('i.video 含广告 Any 但未改写（封装/解析未对齐），放行 len=' + bytes.length + ' head=' + hexHead(bytes, 12));
    return finish();
  }
  log('i.video 页面广告已清理：' + bytes.length + ' -> ' + newBytes.length + ' 字节');
  return finish({ body: newBytes });
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

(function main() {
  try {
    var url = '';
    if (typeof $request !== 'undefined' && $request && $request.url) {
      url = String($request.url);
    }
    var body = (typeof $response !== 'undefined' && $response) ? $response.body : undefined;
    if (body === undefined || body === null) {
      log('脚本被触发但无 Body：' + url + '（检查 requires_body=true）');
      return finish();
    }

    var bodyInfo;
    if (typeof body === 'string') bodyInfo = 'string(' + body.length + ')';
    else bodyInfo = ((body.constructor && body.constructor.name) || typeof body) + '(' + (typeof body.byteLength === 'number' ? body.byteLength : body.length) + ')';
    log('命中 ' + url + ' body=' + bodyInfo);

    if (/^https?:\/\/iacc\.qq\.com(\/|$)/i.test(url)) {
      return handleIacc(body);
    }
    if (/^https?:\/\/i\.video\.qq\.com(\/|$)/i.test(url)) {
      return handleIVideo(body);
    }
    if (/^https?:\/\/(svv|vv)\.video\.qq\.com\//i.test(url)) {
      // svv 走 JSON；vv.video.qq.com/getvinfo 返回 XML，按首个非空白字符分流
      var text = bodyToText(body);
      if (text === null) return finish();
      if (text.replace(/^\s+/, '').charAt(0) === '<') return handleVinfoXml(text);
      return handleVinfo(text);
    }
    return finish();
  } catch (err) {
    log('脚本异常：' + err);
    return finish();
  }
})();