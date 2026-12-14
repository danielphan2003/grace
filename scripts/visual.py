"""Render Grace screens with production components, then group variants at native resolution."""
import argparse
import os
from pathlib import Path
import subprocess

from PIL import Image, ImageDraw, ImageFont

root = Path(__file__).resolve().parents[1]
out = root / ".visual"
parser = argparse.ArgumentParser()
parser.add_argument("platform", choices=("android", "web", "all"))
parser.add_argument("screen", nargs="?", default="")
args = parser.parse_args()
screen = args.screen.lower().replace(" ", "-")


def stitch(platform, labels):
    folder = out / platform
    for name in sorted(folder.glob("*-0.png")):
        route = name.stem[:-2]
        if screen and screen != route:
            continue
        frames = [Image.open(folder / f"{route}-{i}.png") for i in range(len(labels))]
        columns = 2 if platform == "web" else 4
        width = max(image.width for image in frames) + 32
        height = max(image.height for image in frames) + 84
        sheet = Image.new("RGB", (columns * width, height * (len(frames) // columns)), "#252630")
        draw = ImageDraw.Draw(sheet)
        font = None
        for candidate in (
            "DejaVuSans.ttf",
            "/usr/share/fonts/google-noto/NotoSans-Regular.ttf",
            "/usr/share/fonts/liberation-sans/LiberationSans-Regular.ttf",
        ):
            try:
                font = ImageFont.truetype(candidate, 24)
                break
            except OSError:
                continue
        if font is None:
            font = ImageFont.load_default(size=24)
        for i, (frame, label) in enumerate(zip(frames, labels)):
            x = (i % columns) * width + (width - frame.width) // 2
            y = (i // columns) * height
            draw.text((x, y + 18), f"{route}   /   {label}", font=font, fill="#e6e8ff")
            sheet.paste(frame, (x, y + 60))
        path = out / f"{platform}-{route}.png"
        sheet.save(path, compress_level=2)
        print(path, flush=True)


if args.platform in ("android", "all"):
    env = os.environ.copy()
    if Path("/usr/lib/jvm/java-21-openjdk").exists():
        env["JAVA_HOME"] = "/usr/lib/jvm/java-21-openjdk"
    subprocess.run(["./gradlew", "testDebugUnitTest", "--tests", "*VisualTest",
                    f"-Pvisual={out / 'android'}", f"-Pscreen={screen}"],
                   env=env, cwd=root / "apps/mobile/android", check=True)
    stitch("android", ["412 dp dark", "412 dp light", "320 dp dark", "320 dp light · 150%"])

if args.platform in ("web", "all"):
    if not (root / "apps/server/dist/grace-server").exists():
        subprocess.run(["pnpm", "build:server"], cwd=root, check=True)
    subprocess.run(["pnpm", "build:web"], cwd=root, check=True)
    subprocess.run(["node", "scripts/ui-snapshots.ts", str(out / "web"), screen], cwd=root, check=True)
    stitch("web", ["Desktop dark", "Desktop light", "Mobile dark", "Mobile light"])
