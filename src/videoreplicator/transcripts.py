"""Normalize provider timestamps without inventing or extrapolating alignment."""
import math
import re
import unicodedata


def _content(text):
    return ''.join(c for c in text if not c.isspace() and not unicodedata.category(c).startswith('P'))


def transcript_rows(raw, text, duration):
    fallback = [{"start": 0, "end": duration, "text": text, "timing": "whole_audio"}]
    output = raw.get('output', {}) if isinstance(raw, dict) else {}
    sentences = output.get('sentences') or ([output['sentence']] if output.get('sentence') else [])
    rows = []
    try:
        for sentence in sentences:
            if sentence.get('sentence_end') is False:
                return fallback
            words = sentence.get('words')
            if words:
                pending = None
                for word in words:
                    if word.get('fixed') is False:
                        return fallback
                    start, end = word['begin_time'] / 1000, word['end_time'] / 1000
                    if not _valid(start, end, duration):
                        return fallback
                    value = word['text'] + word.get('punctuation', '')
                    if pending is None:
                        pending = {"start": start, "end": end, "text": value, "timing": "asr_sentence"}
                    else:
                        if start < pending['end'] - 0.001:
                            return fallback
                        pending['end'] = end
                        pending['text'] += value
                    if re.search(r'[。！？.!?][\s\"\u201d\u2019]*$', value):
                        rows.append(pending)
                        pending = None
                if pending:
                    rows.append(pending)
            else:
                rows.append({"start": sentence['begin_time'] / 1000, "end": sentence['end_time'] / 1000,
                             "text": sentence['text'], "timing": "asr_sentence"})
        # Transcription endpoints that already return sentence segments use seconds.
        if not sentences and isinstance(raw, dict):
            rows = [{"start": s['start'], "end": s['end'], "text": s['text'], "timing": "asr_sentence"}
                    for s in raw.get('segments', [])]
        if not rows or not all(_valid(r['start'], r['end'], duration) for r in rows):
            return fallback
        if _content(''.join(r['text'] for r in rows)) != _content(text):
            return fallback  # A final response may contain only the last sentence's timing.
        # Keep the exact original text, including its punctuation and spacing.
        cursor = 0
        for row in rows:
            needed = len(_content(row['text']))
            end = cursor
            consumed = 0
            while end < len(text) and consumed < needed:
                consumed += len(_content(text[end]))
                end += 1
            while end < len(text) and not _content(text[end]):
                end += 1
            row['text'] = text[cursor:end]
            cursor = end
        return rows
    except (KeyError, TypeError, ValueError, AttributeError):
        return fallback


def _valid(start, end, duration):
    return (not isinstance(start, bool) and not isinstance(end, bool)
            and math.isfinite(start) and math.isfinite(end) and 0 <= start < end <= duration)


def timing_note(rows):
    if rows and all(r['timing'] == 'asr_sentence' for r in rows):
        return '视觉镜头时间为模型估计；对白起止时间来自 ASR，可点击时间定位，识别时间可能存在偏差。'
    return '视觉镜头时间为模型估计；ASR 未提供完整有效的对白时间戳，以下为整段音轨转写。'
