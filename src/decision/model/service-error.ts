// 模型服务错误分类：transport 提供安全原因，HTTP 入口据此说明尚未执行的请求。
export type ModelServiceErrorKind = "rate_limit" | "unavailable" | "timeout" | "network" | "invalid_response";

// 错误文字由本地代码生成，不保留供应商响应正文或 API key。
export class ModelServiceError extends Error {
  constructor(public readonly kind: ModelServiceErrorKind, message: string, public readonly httpStatus?: number) {
    super(message);
    this.name = "ModelServiceError";
  }
}
