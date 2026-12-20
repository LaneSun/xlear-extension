/**
 * 内容脚本专用的语言模块。
 *
 * 内容脚本会在每个 X 页面上运行，完整字典含四个语言的全部界面文案（约 110KB 源码）。
 * 它只需要卡片、弹窗与少量通用词，因此这里直接使用生成好的瘦身叶子字典。
 * 注意只按相对路径导入叶子模块，不经过桶文件，避免把用不到的文案一起打进产物。
 */
import { translate, type Params } from "../contract/i18n/index.ts";
import { CONTENT_DICT } from "../contract/i18n/dict.content.ts";
import { applyLocale, localeSignal } from "./core/locale.ts";

export { applyLocale, localeSignal };

export function t(key: string, params?: Params): string {
  return translate(CONTENT_DICT, localeSignal.value, key, params);
}
