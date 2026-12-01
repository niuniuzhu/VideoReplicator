"""Small, fully decodable reference images for model and storage fixtures."""
import base64
import io

from PIL import Image


def png_uri(shade=0):
    stream = io.BytesIO()
    Image.new("RGB", (4, 4), (shade, 24, 32)).save(stream, "PNG")
    return "data:image/png;base64," + base64.b64encode(stream.getvalue()).decode()
