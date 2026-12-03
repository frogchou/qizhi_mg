"""Render an approved PNG with exact dimensions and optional typeset text."""
import hashlib
import io
import json
import sys

from PIL import Image, ImageDraw, ImageFont, ImageOps, ImageStat, PngImagePlugin

class LimitedOutput:
    """Keep an encoded export within the host byte budget as Pillow writes its PNG chunks."""
    def __init__(self, stream, limit):
        self.stream = stream
        self.limit = limit
        self.size = 0

    def write(self, data):
        self.size += len(data)
        if self.size > self.limit:
            print(f"IMAGE_EXPORT_BYTES: {self.size}", file=sys.stderr)
            sys.exit(3)
        return self.stream.write(data)

    def flush(self):
        self.stream.flush()


def text_region(width, height, position):
    fractions = {
        "left": (.055, .09, .49, .91),
        "right": (.51, .09, .945, .91),
        "bottom": (.08, .63, .92, .94),
    }
    return tuple(round(n * (width if i % 2 == 0 else height))
                 for i, n in enumerate(fractions[position]))


def wrapped_lines(text, font, max_width):
    lines = []
    punctuation = "，。、；：！？,;:!?"
    for paragraph in text.split("\n"):
        line = ""
        if not paragraph:
            lines.append("")
        for char in paragraph:
            if line and font.getlength(line + char) > max_width:
                # At the edge of the caption region, prefer a completed clause or word.
                split = max((i + 1 for i, c in enumerate(line)
                             if c in punctuation or c.isspace()), default=len(line))
                if split == len(line) and char in punctuation and split > 1:
                    split -= 1
                lines.append(line[:split])
                line = line[split:]
            line += char
        if line:
            lines.append(line)
    return lines


def caption_image(image, caption, font_path):
    text = caption["text"]
    areas = {key: text_region(*image.size, key) for key in ("left", "right", "bottom")}
    luminance = image.convert("L")
    position = caption.get("position") or min(areas, key=lambda key: ImageStat.Stat(luminance.crop(areas[key])).stddev[0])
    x0, y0, x1, y1 = areas[position]
    draw = ImageDraw.Draw(image)
    start = max(14, min(120, round(min(image.size) * .080)))
    for size in range(start, 11, -2):
        try:
            font = ImageFont.truetype(font_path, size)
        except OSError:
            raise ValueError("节点缺少可用的楷体字体。")
        lines = wrapped_lines(text.replace("\r\n", "\n").replace("\r", "\n"), font, x1 - x0)
        step = round(size * 1.42)
        occupied = step * len(lines)
        if occupied <= y1 - y0 and all(font.getlength(line) <= x1 - x0 for line in lines):
            break
    else:
        raise ValueError("指定画幅与文字区域无法容纳全部文字，请缩短文字或扩大画幅。")
    missing = bytes(font.getmask("\U0010ffff"))
    if any(not c.isspace() and bytes(font.getmask(c)) == missing for c in set(text)):
        raise ValueError("节点楷体缺少本次文字所需的字形。")
    y = y0 + (y1 - y0 - occupied) // 2
    boxes = []
    stroke = max(1, round(size / 26))
    for line in lines:
        if line.strip():
            x = x0 if position != "bottom" else round((image.width - font.getlength(line)) / 2)
            box = draw.textbbox((x, y), line, font=font, anchor="lt", stroke_width=stroke)
            median = ImageStat.Stat(luminance.crop(box)).median[0]
            ink, halo = ((24, 24, 24), (246, 246, 246)) if median >= 128 else ((247, 247, 247), (25, 25, 25))
            draw.text((x, y), line, font=font, anchor="lt", fill=ink, stroke_width=stroke, stroke_fill=halo)
            boxes.append(list(box))
        y += step
    return {"text": text, "position": position, "font": font.getname()[0], "size": size, "boxes": boxes, "lines": lines}


def main():
    settings = json.loads(sys.argv[1])
    limits = json.loads(sys.argv[3])
    target = (settings["width"], settings["height"])
    if not all(type(n) is int and limits["minEdge"] <= n <= limits["maxEdge"] for n in target):
        raise ValueError("导出图片的宽高超过允许范围。")
    if target[0] * target[1] > limits["maxPixels"]:
        raise ValueError("导出图片超过本节点像素预算。")
    if (target[0] * 3 + 1) * target[1] > limits["maxScanlineBytes"]:
        raise ValueError("导出图片超过本节点解压扫描线预算。")
    source = sys.stdin.buffer.read(limits["exportBytes"] + 1)
    if len(source) > limits["exportBytes"]:
        raise ValueError("原生图片超出允许的文件大小。")
    with Image.open(io.BytesIO(source), formats=["PNG"]) as original:
        if original.width * original.height > limits["maxPixels"] or getattr(original, "n_frames", 1) != 1:
            raise ValueError("原生底图超出像素限制或包含多帧。")
        rgba = original.convert("RGBA")
        image = Image.new("RGB", rgba.size, "white")
        image.paste(rgba, mask=rgba.getchannel("A"))
    image = ImageOps.fit(image, target, method=Image.Resampling.LANCZOS)
    receipt = {"sourceSha256": hashlib.sha256(source).hexdigest(), "width": image.width, "height": image.height}
    if "caption" in settings:
        receipt["caption"] = caption_image(image, settings["caption"], sys.argv[2])
    info = PngImagePlugin.PngInfo()
    info.add_itxt("qizhi.layout", json.dumps(receipt, ensure_ascii=False, separators=(",", ":")))
    image.save(LimitedOutput(sys.stdout.buffer, limits["exportBytes"]), format="PNG", pnginfo=info)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, Image.DecompressionBombError) as exc:
        public = str(exc) if isinstance(exc, ValueError) else "原生底图无法解码为有效的单帧 PNG。"
        print("IMAGE_EXPORT: " + public[:200], file=sys.stderr)
        sys.exit(2)
