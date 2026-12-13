/**
 * huya-danmu vendor 库类型声明（lib.js：Taf/TafMx/HUYA，MIT，来源 biliLive-tools / BacooTang）。
 * 声明为 any 以便 TS 调用；结构体字段名与运行时 vendor 完全一致。
 */

declare module "./lib.js" {
  // biome-ignore lint: vendor JS 无类型，any 传递
  export const Taf: any;
  export const TafMx: any;
  export const HUYA: any;
  // biome-ignore lint: vendor JS 无类型
  export const List: any;
}
