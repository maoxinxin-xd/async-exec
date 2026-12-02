/**
 * 迁移适配器：把迁移前“一个平铺 Schema + 条件约束”的旧入参，翻译成“场景地址 + 入参”。
 * 目的是让迁移前的全部校验断言原样保留，作为“场景写法没有丢规则”的回归标准。
 *   layer_decomposition === true  → #layers（并去掉该字段，它是场景的固定值）
 *   background === "transparent"  → #rgba  （并去掉该字段）
 *   layer_decomposition === false → 等同不传
 *   其余                          → #generate
 */
export function route(id: string, params: any): [string, any] {
  if (params === null || typeof params !== "object" || Array.isArray(params)) return [`${id}#generate`, params];
  const p = { ...params };
  if (p.layer_decomposition === true) {
    delete p.layer_decomposition;
    return [`${id}#layers`, p];
  }
  if (p.layer_decomposition === false) delete p.layer_decomposition;
  if (p.background === "transparent") {
    delete p.background;
    return [`${id}#rgba`, p];
  }
  return [`${id}#generate`, p];
}
