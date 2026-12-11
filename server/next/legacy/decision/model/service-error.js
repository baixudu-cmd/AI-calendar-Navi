// 错误文字由本地代码生成，不保留供应商响应正文或 API key。
export class ModelServiceError extends Error {
    kind;
    httpStatus;
    constructor(kind, message, httpStatus) {
        super(message);
        this.kind = kind;
        this.httpStatus = httpStatus;
        this.name = "ModelServiceError";
    }
}
