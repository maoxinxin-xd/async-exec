export class CapabilityError extends Error {
  constructor(message: string, public readonly problems: string[] = []) {
    super(problems.length ? `${message}:\n  - ${problems.join("\n  - ")}` : message);
    this.name = "CapabilityError";
  }
}

export class CapabilityNotFoundError extends Error {
  constructor(id: string) {
    super(`Capability "${id}" is not registered`);
    this.name = "CapabilityNotFoundError";
  }
}

/** 地址写错：能力有场景却没写 `#场景`、场景不存在、或给没有场景的能力写了 `#场景`。是调用方式的错误，不是入参校验失败，直接抛。 */
export class ScenarioError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScenarioError";
  }
}

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplateError";
  }
}

export class SecretNotFoundError extends Error {
  constructor(name: string, description?: string) {
    super(`Secret "${name}" is not available${description ? ` (${description})` : ""}; provide it through the SecretProvider`);
    this.name = "SecretNotFoundError";
  }
}

/** 模板语法错误（注册时由静态检查抛出；运行时遇到则按 CONFIG 处理） */
export class TemplateSyntaxError extends TemplateError {
  constructor(message: string) {
    super(message);
    this.name = "TemplateSyntaxError";
  }
}

/** 对账（resolve）的调用有误：任务不存在、不是 unknown、参数不合法、结果不符合 output Schema 等 */
export class ResolveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResolveError";
  }
}
