"""rpgcg —— 从 RPG Maker 游戏里提取「带图片的剧情片段」。

流水线：
    detect  ->  loaders  ->  simulate  ->  segment  ->  export

只做静态解析，不运行游戏、不注入进程。
"""

__version__ = "0.1.0"
