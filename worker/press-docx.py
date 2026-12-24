"""Bounded extraction of DOCX text; no filesystem extraction or external entities."""
import io
import sys
import zipfile
import xml.etree.ElementTree as ET

MAX_XML = 8 * 1024 * 1024
WORD_NS = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


def extract(data):
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        info = archive.getinfo("word/document.xml")
        if info.file_size > MAX_XML:
            raise ValueError("DOCX document exceeds XML limit")
        xml = archive.read(info)
    xml_text = xml.decode("utf-8-sig")
    if "<!DOCTYPE" in xml_text.upper() or "<!ENTITY" in xml_text.upper():
        raise ValueError("DOCX DTD is not permitted")
    root = ET.fromstring(xml_text)
    paragraphs = []
    for paragraph in root.iter(WORD_NS + "p"):
        paragraphs.append("".join(node.text or "" for node in paragraph.iter(WORD_NS + "t")))
    return "\n".join(paragraphs)


if __name__ == "__main__":
    sys.stdout.write(extract(sys.stdin.buffer.read(25 * 1024 * 1024 + 1)))
