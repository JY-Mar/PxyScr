/*
 * NAME            : tencent_video_adblock
 * AUTHOR          : JY-Mar
 * REPO            : https://github.com/JY-Mar/PxyRes
 * UPDATER         : JY-Mar
 * UPDATED         : 2026-12-28 15:35:23 +0800
 * DESC            : 文件描述
 */
/**
 * 腾讯视频 iOS 去广告 · Loon 响应脚本
 *
 * 适配接口（均由 2026-12-26 ProxyPin 抓包确认）：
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
 *          pendantAdConfig.openStatus 置 false、showTimesPerDay 置 0；
 *          所有替换均为 ASCII，替换后通过补空格把 JSON 段字节长度对齐回原值，保证外层长度字段仍然自洽。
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
 * 清理一个 video_info 对象（{ vl: { vi: [...] } }），返回改动次数。
 */
function cleanVideoInfo(vi) {
  var count = 0;
  if (!vi || typeof vi !== 'object') return 0;
  var vl = vi.vl;
  if (!vl || !vl.vi || !vl.vi.length) return 0;

  for (var i = 0; i < vl.vi.length; i++) {
    var v = vl.vi[i];
    if (!v || typeof v !== 'object') continue;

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
  }
  return count;
}

function handleVinfo(body) {
  var text;
  if (typeof body === 'string') {
    text = body;
  } else if (body && typeof body.length === 'number') {
    // 理论上不会走到这里（该接口声明为文本模式），兜底解码
    var arr = [];
    for (var b = 0; b < body.length; b++) arr.push(body[b] & 0xff);
    text = utf8Decode(arr);
  } else {
    return finish();
  }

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
  } else if (root.vl) {
    // getvinfo（单条）：video_info 字段直接在顶层
    changed += cleanVideoInfo(root);
  }

  if (changed > 0) {
    log('getvinfo 清理广告字段 ' + changed + ' 处');
    return finish({ body: JSON.stringify(root) });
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
  // 必须拿到二进制 Body（插件中已配置 binary-body-mode=true），否则前缀/后缀里的非 UTF-8 字节无法原样回写
  var bytes = body;
  if (typeof ArrayBuffer !== 'undefined' && body instanceof ArrayBuffer) {
    bytes = new Uint8Array(body);
  }
  if (!bytes || typeof bytes === 'string' || typeof bytes.length !== 'number') {
    log('iacc 响应不是二进制 Body，请确认插件已设置 binary-body-mode=true');
    return finish();
  }
  var marker = asciiBytes('{"appConfig"');
  var start = indexOfBytes(bytes, marker, 0);
  if (start < 0) return finish(); // 不是广告配置响应（iacc 还承载其他 protobuf 接口），原样放行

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

  log('iacc 广告配置已改写：关闭开屏/挂件广告（JSON ' + jsonLen + ' 字节，等长）');
  return finish({ body: out });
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
    if (body === undefined || body === null) return finish();

    if (/^https?:\/\/iacc\.qq\.com(\/|$)/i.test(url)) {
      return handleIacc(body);
    }
    if (/^https?:\/\/svv\.video\.qq\.com\/(batchvinfo|getvinfo)/i.test(url)) {
      return handleVinfo(body);
    }
    return finish();
  } catch (err) {
    log('脚本异常：' + err);
    return finish();
  }
})();