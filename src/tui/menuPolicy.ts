/** LineInput 候选菜单的按键归属策略（独立于 ink，供测试直接引用） */

/**
 * 菜单是否截获 ↑↓。
 *
 * - browsingHistory（正在历史浏览：上次 ↑↓ 召回的文本未经编辑）时一律放行——
 *   召回的 /m、@path 等文本会顺带打开候选菜单，若按候选数量截获，历史翻页会
 *   在这些条目上卡死。
 * - 非浏览态：有真实可切换的候选才截获。唯一候选且与当前 token 完全一致
 *   （输入了精确命令、@路径已补全）时菜单只是回显，同样放行历史导航。
 */
export function menuCapturesArrows(menu: string[], currentToken: string, browsingHistory: boolean): boolean {
  if (browsingHistory) return false;
  return menu.length > 0 && !(menu.length === 1 && menu[0] === currentToken);
}
