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

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplateError";
  }
}

export class SecretNotFoundError extends Error {
  constructor(name: string) {
    super(`Secret "${name}" is not available`);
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
