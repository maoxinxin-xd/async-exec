/**
 * 火山方舟（Ark）直连接口的公共常量：Seedream（图片）和 Seedance（视频）共用。
 */

/** 方舟 API 根地址（北京地域，含 /api/v3，不带结尾斜杠）。走网关或其他地域时，用 config.BASE_URL 覆盖。 */
export const ARK_BASE_URL = "https://ark.cn-beijing.volces.com/api/v3";

/** BASE_URL 的格式：http(s)://host[:port][/prefix]，不能以 / ? # 结尾（路径由定义自己拼） */
export const BASE_URL_PATTERN = "^https?://[^\\s?#]*[^/\\s?#]$";

/** 官方错误码文档 */
export const ARK_ERRORS_DOC = "https://ark.volcengine.com/region:cn-beijing/docs/error-codes";
