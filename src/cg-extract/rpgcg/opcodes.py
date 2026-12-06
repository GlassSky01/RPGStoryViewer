"""RPG Maker MV/MZ 事件指令表。

只列出本工具关心的指令；其余指令一律走「忽略」通道，但仍会把出现次数记进报告，
免得「看起来什么都没漏」。
"""

from __future__ import annotations

# ---- 图片 ---------------------------------------------------------------
SHOW_PICTURE = 231
MOVE_PICTURE = 232
ROTATE_PICTURE = 233
TINT_PICTURE = 234
ERASE_PICTURE = 235

# ---- 文本 ---------------------------------------------------------------
SHOW_TEXT = 101
SHOW_TEXT_LINE = 401
SHOW_TEXT_SCRIPT = 405  # 文本里的 \V[n] 之类
SHOW_CHOICES = 102
WHEN_CHOICE = 402
WHEN_CANCEL = 403
END_CHOICES = 404

SHOW_SCROLLING_TEXT = 105
SHOW_SCROLLING_TEXT_LINE = 405

# ---- 流程 ---------------------------------------------------------------
IF = 111
ELSE = 411
END_IF = 412
LOOP = 112
BREAK_LOOP = 113
EXIT_EVENT = 115
COMMON_EVENT = 117
LABEL = 118
JUMP = 119
CALL_COMMON_EVENT = 117

STOP = 0

# ---- 屏幕 / 转场 --------------------------------------------------------
TRANSFER_PLAYER = 201
SET_VEHICLE_LOCATION = 202
FADEOUT_SCREEN = 221
FADEIN_SCREEN = 222
TINT_SCREEN = 223
SHAKE_SCREEN = 225
WAIT = 230
SHOW_BALLOON_ICON = 213
SHOW_ANIMATION = 212

# ---- 音频 ---------------------------------------------------------------
PLAY_BGM = 241
FADE_OUT_BGM = 242
PLAY_BGS = 245
PLAY_ME = 249
PLAY_SE = 250
STOP_SE = 251

# ---- 注释 ---------------------------------------------------------------
COMMENT = 108
COMMENT_CONT = 408

# ---- 脚本 ---------------------------------------------------------------
SCRIPT = 355
SCRIPT_CONT = 655

# ---- 其他 ---------------------------------------------------------------
SET_MOVE_ROUTE = 205
MOVE_ROUTE_STEP = 505
WAIT_MOVE_ROUTE = 206

# 指令码 -> 中文名（用于报告）
NAMES = {
    SHOW_PICTURE: "显示图片",
    MOVE_PICTURE: "移动图片",
    ROTATE_PICTURE: "旋转图片",
    TINT_PICTURE: "色调图片",
    ERASE_PICTURE: "消除图片",
    SHOW_TEXT: "显示文字",
    SHOW_TEXT_LINE: "文字行",
    SHOW_CHOICES: "显示选项",
    IF: "条件分支",
    ELSE: "否则",
    END_IF: "分支结束",
    LOOP: "循环",
    BREAK_LOOP: "跳出循环",
    EXIT_EVENT: "中断事件处理",
    COMMON_EVENT: "调用公共事件",
    TRANSFER_PLAYER: "场所移动",
    FADEOUT_SCREEN: "淡出画面",
    FADEIN_SCREEN: "淡入画面",
    WAIT: "等待",
    SHOW_BALLOON_ICON: "显示气泡图标",
    PLAY_BGM: "播放BGM",
    PLAY_SE: "播放SE",
    COMMENT: "注释",
    COMMENT_CONT: "注释续行",
    SCRIPT: "脚本",
    SCRIPT_CONT: "脚本续行",
    SET_MOVE_ROUTE: "设置移动路线",
    STOP: "结束",
    # 以下是「记录但不处理」的常见指令，报告里给个中文名便于判断影响
    121: "操作开关",
    122: "操作变量",
    123: "操作独立开关",
    124: "操作计时器",
    125: "增减金钱",
    126: "增减物品",
    127: "增减武器",
    128: "增减防具",
    129: "队伍管理",
    130: "恢复全体",
    131: "增减经验",
    132: "变更战斗BGM",
    133: "变更战斗胜利ME",
    134: "变更存档禁止",
    135: "变更菜单禁止",
    136: "变更遇敌禁止",
    137: "变更整队禁止",
    138: "变更窗口色调",
    201: "场所移动",
    202: "设置交通工具位置",
    203: "设置事件位置",
    204: "地图卷动",
    211: "更改透明状态",
    212: "显示动画",
    214: "等待动画结束",
    216: "恢复移动路线",
    217: "更改游戏对象图像",
    231: "显示图片",
    322: "更改角色图像",
    351: "打开菜单画面",
    352: "打开存档画面",
    353: "游戏结束",
    354: "返回标题画面",
    356: "插件指令",
}

# 会「打断叙事连续性」的指令：下一个对话行应当另起一段
BREAKING = {
    TRANSFER_PLAYER,
    FADEOUT_SCREEN,
    EXIT_EVENT,
}

# 走「忽略」通道但要在报告里点名的指令
NOTABLE_IGNORED = {
    SHOW_ANIMATION,
    SHAKE_SCREEN,
    TINT_SCREEN,
    PLAY_BGM,
    PLAY_BGS,
    PLAY_ME,
    FADE_OUT_BGM,
}


def name(code: int) -> str:
    return NAMES.get(code, f"code{code}")
