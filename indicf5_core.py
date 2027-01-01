import gc
import inspect
import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path

INDICF5_COMMIT = "13f7c4d627cc10111aea8fe9c0039462cacacdc7"
INDICF5_MODEL_ID = "ai4bharat/IndicF5"
DEFAULT_TTS_SPEED = float(os.getenv("TTS_SPEED", "0.88") or "0.88")
DEFAULT_TTS_SEED = int(os.getenv("TTS_SEED", "42") or "42")
DEFAULT_SENTENCE_PAUSE_MS = int(os.getenv("SENTENCE_PAUSE_MS", "350") or "350")
CANONICAL_REF_WAV = "anchor_normal.wav"
PRONUNCIATION_DICT_PATH = Path(__file__).resolve().parent / "data" / "pronunciation_dict.json"

EMOTION_MAP = {
    "normal": "anchor_normal.wav",
    "aggressive": "anchor_aggressive.wav",
    "emotional": "anchor_emotional.wav",
}

EMOTION_PROFILES = {
    "aggressive": {"speed": 1.07, "atempo": 1.07},
    "normal": {"speed": 1.0, "atempo": 1.0},
    "emotional": {"speed": 0.94, "atempo": 0.94},
}


_HINDI_0_19 = [
    "शून्य", "एक", "दो", "तीन", "चार", "पांच", "छह", "सात", "आठ", "नौ",
    "दस", "ग्यारह", "बारह", "तेरह", "चौदह", "पंद्रह", "सोलह", "सत्रह", "अठारह", "उन्नीस",
]
_HINDI_20_99 = [
    "", "", "बीस", "इक्कीस", "बाईस", "तेईस", "चौबीस", "पच्चीस", "छब्बीस", "सत्ताईस", "अट्ठाईस", "उनतीस",
    "तीस", "इकतीस", "बत्तीस", "तैंतीस", "चौंतीस", "पैंतीस", "छत्तीस", "सैंतीस", "अड़तीस", "उनतालीस",
    "चालीस", "इकतालीस", "बयालीस", "तैंतालीस", "चवालीस", "पैंतालीस", "छियालीस", "सैंतालीस", "अड़तालीस", "उनचास",
    "पचास", "इक्यावन", "बावन", "तिरपन", "चौवन", "पचपन", "छप्पन", "सत्तावन", "अट्ठावन", "उनसठ",
    "साठ", "इकसठ", "बासठ", "तिरसठ", "चौंसठ", "पैंसठ", "छियासठ", "सड़सठ", "अड़सठ", "उनहत्तर",
    "सत्तर", "इकहत्तर", "बहत्तर", "तिहत्तर", "चौहत्तर", "पचहत्तर", "छिहत्तर", "सतहत्तर", "अठहत्तर", "उनासी",
    "अस्सी", "इक्यासी", "बयासी", "तिरासी", "चौरासी", "पचासी", "छियासी", "सत्तासी", "अट्ठासी", "नवासी",
    "नब्बे", "इक्यानवे", "बानवे", "तिरानवे", "चौरानवे", "पचानवे", "छियानवे", "सत्तानवे", "अट्ठानवे", "निन्यानवे",
]
_HINDI_MONTHS = {
    1: "जनवरी", 2: "फरवरी", 3: "मार्च", 4: "अप्रैल", 5: "मई", 6: "जून",
    7: "जुलाई", 8: "अगस्त", 9: "सितंबर", 10: "अक्टूबर", 11: "नवंबर", 12: "दिसंबर",
}
_HINDI_ORDINALS = {
    1: "पहली", 2: "दूसरी", 3: "तीसरी", 4: "चौथी", 5: "पांचवीं",
    6: "छठी", 7: "सातवीं", 8: "अठवीं", 9: "नौवीं", 10: "दसवीं",
    11: "ग्यारहवीं", 12: "बारहवीं",
}
_ACRONYM_MAP = {
    "UPI": "यूपीआई", "RBI": "आरबीआई", "PM": "पीएम", "CM": "सीएम", "AI": "एआई",
    "BJP": "बीजेपी", "GST": "जीएसटी", "OTP": "ओटीपी", "ATM": "एटीएम", "SIM": "सिम",
    "SMS": "एसएमएस", "CCTV": "सीसीटीवी", "FIR": "एफआईआर", "IMD": "आईएमडी",
    "ISRO": "इसरो", "BCCI": "बीसीसीआई", "NH": "एनएच", "MP": "एमपी", "MLA": "एमएलए",
    "LED": "एलईडी", "GPS": "जीपीएस", "WIFI": "वाईफाई", "APP": "ऐप",
    "WHATSAPP": "व्हाट्सएप", "INSTAGRAM": "इंस्टाग्राम", "YOUTUBE": "यूट्यूब",
    "FACEBOOK": "फेसबुक", "LIVE": "लाइव", "BREAKING": "ब्रेकिंग", "NEWS": "न्यूज़",
    "YATRA": "यात्रा", "CRPF": "सीआरपीएफ", "NDRF": "एनडीआरएफ", "CBSE": "सीबीएसई",
    "JAC": "जैक", "IIT": "आईआईटी", "NIT": "एनआईटी", "AIIMS": "एम्स",
    "CEN": "सीईएन", "RRB": "आरआरबी", "ALP": "एएलपी", "CBT": "सीबीटी", "SBI": "एसबीआई", "PO": "पीओ",
    "PDF": "पीडीएफ", "COVID": "कोविड", "GDP": "जीडीपी", "EMI": "ईएमआई", "KYC": "केवाईसी",
    "PAN": "पैन", "AADHAAR": "आधार", "EV": "ईवी", "SUV": "एसयूवी",
    "HIGH": "हाई", "COURT": "कोर्ट", "SUPREME": "सुप्रीम", "POLICE": "पुलिस",
    "ALERT": "अलर्ट", "UPDATE": "अपडेट", "REPORT": "रिपोर्ट", "DIGITAL": "डिजिटल",
    "ONLINE": "ऑनलाइन", "OFFLINE": "ऑफलाइन", "BANK": "बैंक", "LOAN": "लोन",
    "TAX": "टैक्स", "DATA": "डेटा", "SMART": "स्मार्ट", "PHONE": "फोन",
    "TRAIN": "ट्रेन", "BUS": "बस", "METRO": "मेट्रो", "AIRPORT": "एयरपोर्ट",
    "HIGHWAY": "हाईवे", "GOLD": "गोल्ड", "SILVER": "सिल्वर", "PETROL": "पेट्रोल",
    "DIESEL": "डीजल", "LPG": "एलपीजी", "CNG": "सीएनजी",
}
_LETTER_HINDI = {
    "A": "ए", "B": "बी", "C": "सी", "D": "डी", "E": "ई", "F": "एफ", "G": "जी",
    "H": "एच", "I": "आई", "J": "जे", "K": "के", "L": "एल", "M": "एम", "N": "एन",
    "O": "ओ", "P": "पी", "Q": "क्यू", "R": "आर", "S": "एस", "T": "टी", "U": "यू",
    "V": "वी", "W": "डब्ल्यू", "X": "एक्स", "Y": "वाई", "Z": "जेड",
}
_PHONETIC_CONS = {
    "b": "ब", "c": "क", "d": "ड", "f": "फ", "g": "ग", "h": "ह", "j": "ज",
    "k": "क", "l": "ल", "m": "म", "n": "न", "p": "प", "q": "क", "r": "र",
    "s": "स", "t": "ट", "v": "व", "w": "व", "x": "क्स", "y": "य", "z": "ज",
}
_PHONETIC_VOWELS = {"a": "अ", "e": "ए", "i": "इ", "o": "ओ", "u": "उ"}


def int_to_hindi_words(n: int) -> str:
    if n < 0:
        return "माइनस " + int_to_hindi_words(-n)
    if n < 20:
        return _HINDI_0_19[n]
    if n < 100:
        return _HINDI_20_99[n - 18]
    if n < 1000:
        q, r = divmod(n, 100)
        return f"{_HINDI_0_19[q]} सौ" + (f" {int_to_hindi_words(r)}" if r else "")
    if n < 100000:
        q, r = divmod(n, 1000)
        return f"{int_to_hindi_words(q)} हजार" + (f" {int_to_hindi_words(r)}" if r else "")
    if n < 10000000:
        q, r = divmod(n, 100000)
        return f"{int_to_hindi_words(q)} लाख" + (f" {int_to_hindi_words(r)}" if r else "")
    q, r = divmod(n, 10000000)
    return f"{int_to_hindi_words(q)} करोड़" + (f" {int_to_hindi_words(r)}" if r else "")


def number_str_to_hindi(num_str: str) -> str:
    s = num_str.translate(str.maketrans("०१२३४५६७८९", "0123456789")).replace(",", "").strip()
    if "." in s:
        whole_s, frac_s = s.split(".", 1)
        whole_w = int_to_hindi_words(int(whole_s or "0"))
        frac_w = " ".join(_HINDI_0_19[int(ch)] for ch in frac_s if ch.isdigit())
        return f"{whole_w} दशमलव {frac_w}".strip()
    return int_to_hindi_words(int(s or "0"))


def english_token_to_devanagari(tok: str) -> str:
    upper = tok.upper()
    if upper in _ACRONYM_MAP:
        return _ACRONYM_MAP[upper]
    if tok.isupper() and 2 <= len(tok) <= 6:
        return "".join(_LETTER_HINDI.get(ch, ch) for ch in upper)
    # Fallback phonetic transliteration for remaining Latin words
    out = []
    i = 0
    low = tok.lower()
    while i < len(low):
        ch = low[i]
        if ch in _PHONETIC_VOWELS:
            out.append(_PHONETIC_VOWELS[ch])
        elif ch in _PHONETIC_CONS:
            out.append(_PHONETIC_CONS[ch])
        i += 1
    return "".join(out) or tok


def convert_symbols_to_hindi(text: str) -> str:
    """Convert URLs, dates, notification codes, times, ordinals, units, numbers, and English words into Devanagari."""
    out = (text or "").translate(str.maketrans("०१२३४५६७८९", "0123456789"))
    # Strip raw URLs/domains so TTS never spells domains
    out = re.sub(r"https?://\S+", " आधिकारिक वेबसाइट ", out, flags=re.IGNORECASE)
    out = re.sub(r"\b(?:www\.)?[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:com|in|org|net|gov|edu|bank\.in|co\.in|nic\.in)\b", " आधिकारिक वेबसाइट ", out, flags=re.IGNORECASE)
    out = re.sub(r"(आधिकारिक\s+वेबसाइट\s*){2,}", "आधिकारिक वेबसाइट ", out)
    # Remove awkward spoken "स्लेश" / "slash"
    out = re.sub(r"\b(?:slash)\b|स्लेश", " ", out, flags=re.IGNORECASE)
    # Currency & percentage
    out = re.sub(r"₹\s*([0-9]+(?:[.,][0-9]+)?)", r"\1 रुपये", out)
    out = out.replace("₹", " रुपये ")
    out = re.sub(r"([0-9]+(?:[.,][0-9]+)?)\s*%", r"\1 प्रतिशत", out)
    out = out.replace("%", " प्रतिशत ")

    # Dates: DD/MM/YYYY or DD-MM-YYYY
    def _repl_date(m):
        d, mo, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
        month_hi = _HINDI_MONTHS.get(mo, str(mo))
        return f" {int_to_hindi_words(d)} {month_hi} {int_to_hindi_words(y)} "
    out = re.sub(r"\b(\d{1,2})[/-](\d{1,2})[/-](\d{4})\b", _repl_date, out)

    # Notification/reference codes like 01/2026 -> 01 2026 (no "स्लेश")
    out = re.sub(r"\b(\d+)\s*/\s*(\d+)\b", r"\1 \2", out)

    # Times: HH:MM (AM/PM)
    def _repl_time(m):
        h, mi = int(m.group(1)), int(m.group(2))
        ampm = (m.group(3) or "").strip().upper()
        suffix = " सुबह" if ampm == "AM" else (" शाम" if ampm == "PM" and h < 8 else (" रात" if ampm == "PM" else ""))
        if mi == 0:
            return f" {int_to_hindi_words(h)} बजे{suffix} "
        return f" {int_to_hindi_words(h)} बजकर {int_to_hindi_words(mi)} मिनट{suffix} "
    out = re.sub(r"\b(\d{1,2}):(\d{2})\s*(AM|PM)?\b", _repl_time, out, flags=re.IGNORECASE)

    # Hindi/English ordinals: 10वीं, 1ला, 2री, 1st, 2nd, 3rd, 4th
    def _repl_hi_ord(m):
        n = int(m.group(1))
        suf = m.group(2)
        if n in _HINDI_ORDINALS and suf in {"वीं", "ली", "री", "थी", "ठी"}:
            return _HINDI_ORDINALS[n]
        base = int_to_hindi_words(n)
        if suf in {"ला", "रा", "था", "ठा", "वां"}:
            return base + ("वां" if n > 6 or n == 5 else suf)
        return base + ("वीं" if n > 6 or n == 5 else suf)
    out = re.sub(r"(?<!\d)(\d+)(वीं|वां|वें|ला|ली|रा|री|था|थी|ठा|ठी)(?=\s|$|[।,.!?])", _repl_hi_ord, out)
    out = re.sub(r"\b(\d+)(?:st|nd|rd|th)\b", lambda m: _HINDI_ORDINALS.get(int(m.group(1)), int_to_hindi_words(int(m.group(1))) + "वां"), out, flags=re.IGNORECASE)

    # Units (both Hindi short forms and English)
    unit_patterns = [
        (r"(\d+(?:\.\d+)?)\s*°\s*[cC]\b", r"\1 डिग्री सेल्सियस"),
        (r"(\d+(?:\.\d+)?)\s*(?:किमी|km)\b", r"\1 किलोमीटर"),
        (r"(\d+(?:\.\d+)?)\s*(?:किग्रा|kg)\b", r"\1 किलोग्राम"),
        (r"(\d+(?:\.\d+)?)\s*cm\b", r"\1 सेंटीमीटर"),
        (r"(\d+(?:\.\d+)?)\s*mm\b", r"\1 मिलीमीटर"),
        (r"(\d+(?:\.\d+)?)\s*GB\b", r"\1 जीबी"),
        (r"(\d+(?:\.\d+)?)\s*MB\b", r"\1 एमबी"),
        (r"(\d+(?:\.\d+)?)\s*Cr\b", r"\1 करोड़"),
    ]
    for pat, rep in unit_patterns:
        out = re.sub(pat, rep, out, flags=re.IGNORECASE)

    # All remaining numbers (integers & decimals)
    out = re.sub(r"\b\d+(?:\.\d+)?\b", lambda m: number_str_to_hindi(m.group(0)), out)

    # English words & acronyms -> Devanagari
    out = re.sub(r"\b[A-Za-z][A-Za-z0-9]*\b", lambda m: english_token_to_devanagari(m.group(0)), out)

    # Log any leftover Latin letters or digits
    leftovers = re.findall(r"[A-Za-z]+|[0-9\u0966-\u096F]+", out)
    if leftovers:
        print(f"[TTS Normalize] Leftover Latin/digits: {leftovers}")
    return out


def load_pronunciation_dict(dict_path: Path | None = None) -> dict[str, str]:
    p = Path(dict_path) if dict_path else PRONUNCIATION_DICT_PATH
    if not p.is_file():
        return {}
    try:
        raw = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            return {str(k).strip(): str(v).strip() for k, v in raw.items() if str(k).strip() and str(v).strip()}
    except Exception:
        pass
    return {}


def apply_pronunciation_dict(text: str, dict_map: dict[str, str] | None = None) -> str:
    mapping = dict_map if dict_map is not None else load_pronunciation_dict()
    out = text or ""
    for src, dst in mapping.items():
        out = re.sub(rf"(?<!\S){re.escape(src)}(?=[।,.!?\s]|$)", dst, out)
    return out


def fix_hindi_pronunciation_and_punctuation(text: str) -> str:
    """Clean stray punctuation, apply pronunciation dict, and add clarity pause around words easily swallowed by TTS."""
    out = apply_pronunciation_dict(text or "")
    out = re.sub(r"\s*([।,?!])\s*", r"\1 ", out)
    # Give "कलह" a gentle comma pause so IndicF5 articulates the final 'ह' clearly instead of "कल"
    out = re.sub(r"\bकलह\b(?!\s*[।,])", "कलह,", out)
    out = re.sub(r"\s+", " ", out).strip()
    return out


def is_bad_audio_chunk(wav_arr, sample_rate: int, chunk_text: str) -> tuple[bool, str]:
    """Detect clipping, abnormal duration, or near-silence in a synthesized audio chunk."""
    import numpy as np
    arr = np.asarray(wav_arr, dtype=np.float32).squeeze()
    if arr.size == 0 or sample_rate <= 0:
        return True, "empty_audio"
    peak = float(np.max(np.abs(arr)))
    if peak >= 0.995 or float(np.mean(np.abs(arr) >= 0.98)) > 0.01:
        return True, f"clipping(peak={peak:.3f})"
    dur = float(arr.size) / float(sample_rate)
    t_len = len((chunk_text or "").strip())
    if t_len >= 8 and dur < 0.25:
        return True, f"too_short({dur:.2f}s)"
    max_dur = max(6.0, t_len * 0.28)
    if dur > max_dur:
        return True, f"too_long({dur:.2f}s>{max_dur:.1f}s)"
    rms = float(np.sqrt(np.mean(arr ** 2)))
    if rms < 0.002:
        return True, f"too_quiet(rms={rms:.5f})"
    return False, "ok"


def chunk_hindi(text: str, max_chars: int = 180, min_chars: int = 40) -> list[str]:
    clean = convert_symbols_to_hindi(text or "")
    clean = re.sub(r"\[[^\]]{1,80}\]", " ", clean)
    clean = re.sub(r"(?:^|[\s|—:-]+)खास\s+रिपोर्ट\s*[:|—-]*", " ", clean)
    clean = re.sub(r"\b(emotion|script)\s*[:=]\s*(normal|aggressive|emotional)?\s*,?", " ", clean, flags=re.IGNORECASE)
    clean = re.sub(r"\bemotion\s+(normal|aggressive|emotional)\s*,?\s*script\b\s*[:,-]?", " ", clean, flags=re.IGNORECASE)
    clean = re.sub(r"\b[a-z-]+(?:\s+[a-z-]+)?\s+यानी\s+", "", clean, flags=re.IGNORECASE)
    clean = re.sub(r"[^\u0900-\u097FA-Za-z0-9\s,।.?!-]", " ", clean)
    clean = re.sub(r"।+", "।", clean)
    clean = re.sub(r",\s*,+", ",", clean)
    clean = fix_hindi_pronunciation_and_punctuation(clean)
    if not clean:
        return ["ताजा बड़ी खबर।"]
    sents = [s.strip() for s in re.split(r"(?<=[।.?!])\s+", clean) if s.strip()]
    out = []
    for s in sents:
        s_clean = s.strip()
        if s_clean and s_clean[-1] not in "।.?!":
            s_clean += "।"
        if len(s_clean) <= max_chars:
            out.append(s_clean)
        else:
            # Split ONLY at comma/semicolon/dash boundaries so phrases never break mid-clause
            clauses = [c.strip() for c in re.split(r"(?<=[,;—–])\s+", s_clean) if c.strip()]
            buf = ""
            for cl in clauses:
                cand = f"{buf} {cl}".strip()
                if len(cand) > max_chars and buf:
                    out.append(buf)
                    buf = cl
                else:
                    buf = cand
            if buf:
                if len(buf) > 260:
                    words = buf.split()
                    wbuf = ""
                    for w in words:
                        wc = f"{wbuf} {w}".strip()
                        if len(wc) > max_chars and wbuf:
                            out.append(wbuf)
                            wbuf = w
                        else:
                            wbuf = wc
                    if wbuf:
                        out.append(wbuf)
                else:
                    out.append(buf)
    merged: list[str] = []
    for seg in out:
        if merged and (len(seg) < min_chars or len(merged[-1]) < min_chars) and (len(merged[-1]) + 1 + len(seg) <= max_chars):
            merged[-1] = f"{merged[-1]} {seg}"
        else:
            merged.append(seg)
    return merged or ["ताजा बड़ी खबर।"]


def get_audio_duration(file_path: Path) -> float:
    try:
        res = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", str(file_path)],
            capture_output=True,
            text=True,
            check=False,
        )
        return float((res.stdout or "").strip() or 0)
    except Exception:
        return 0.0


def load_ref_texts(ref_texts_path: Path) -> dict[str, str]:
    if not ref_texts_path.is_file():
        raise FileNotFoundError(
            f"Missing {ref_texts_path}. Upload refs/ref_texts.json to Hugging Face dataset (filename -> exact Hindi transcript)."
        )
    data = json.loads(ref_texts_path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"Invalid JSON object in {ref_texts_path}")
    return {str(k).strip(): str(v).strip() for k, v in data.items() if str(v).strip()}


def get_ref_transcript(ref_wav: Path, ref_texts: dict[str, str]) -> str:
    txt = ref_texts.get(ref_wav.name, "").strip()
    if not txt:
        raise ValueError(
            f"Exact transcript missing for '{ref_wav.name}' in refs/ref_texts.json. "
            "Add it to refs/ref_texts.json before running IndicF5."
        )
    return txt


def resolve_voice_ref(emotion: str, search_roots: list[Path]) -> Path:
    """One voice only: always use canonical anchor_normal.wav regardless of emotion tag."""
    for root in search_roots:
        p = root / CANONICAL_REF_WAV
        if p.is_file() and p.stat().st_size > 10000:
            return p
    raise FileNotFoundError(f"Canonical reference WAV missing: refs/{CANONICAL_REF_WAV}")


def validate_refs_strict(ref_dir: Path, ref_texts_path: Path, required_emotions: set[str] | list[str] | None = None) -> dict[str, str]:
    """Validate ONLY refs/anchor_normal.wav: exists, non-empty transcript in refs/ref_texts.json, duration < 10s. Ignores other wavs."""
    problems: list[str] = []
    ref_texts: dict[str, str] = {}

    if not ref_texts_path.is_file():
        problems.append(f"Missing canonical transcript file: refs/{ref_texts_path.name}")
    else:
        try:
            raw = json.loads(ref_texts_path.read_text(encoding="utf-8"))
            if not isinstance(raw, dict):
                problems.append(f"Invalid JSON object in refs/{ref_texts_path.name}")
            else:
                ref_texts = {str(k).strip(): str(v).strip() for k, v in raw.items()}
        except Exception as exc:
            problems.append(f"Could not parse refs/{ref_texts_path.name}: {exc}")

    wav = ref_dir / CANONICAL_REF_WAV
    if not wav.is_file() or wav.stat().st_size <= 10000:
        problems.append(f"Missing required reference clip: refs/{CANONICAL_REF_WAV}")
    else:
        if not ref_texts.get(CANONICAL_REF_WAV, "").strip():
            problems.append(f"Missing or empty transcript for 'refs/{CANONICAL_REF_WAV}' in refs/ref_texts.json")
        try:
            dur = get_audio_duration(wav)
            if dur >= 10.0:
                problems.append(f"Reference clip 'refs/{CANONICAL_REF_WAV}' is {dur:.2f}s (must be < 10.0s)")
        except Exception as exc:
            problems.append(f"Could not read duration of 'refs/{CANONICAL_REF_WAV}': {exc}")

    if problems:
        raise ValueError("Reference validation failed:\n- " + "\n- ".join(problems))
    return {CANONICAL_REF_WAV: ref_texts[CANONICAL_REF_WAV]}


def prepare_ref_clip(src_wav: Path, emotion: str, cache_dir: Path) -> Path:
    out_ref = cache_dir / f"_ref_{emotion}.wav"
    if out_ref.is_file() and out_ref.stat().st_size > 10000:
        return out_ref
    dur = get_audio_duration(src_wav)
    if dur > 10.0:
        raise ValueError(
            f"Reference clip '{src_wav.name}' is {dur:.2f}s (> 10.0s). "
            "Rejecting clip: please trim it at a sentence boundary so it stays under 10 seconds."
        )
    subprocess.run(
        [
            "ffmpeg", "-y", "-i", str(src_wav),
            "-ar", "24000", "-ac", "1",
            "-af", "highpass=f=80,loudnorm=I=-16:TP=-1.5:LRA=11",
            str(out_ref),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return out_ref


BULLETIN_PAIR_ORDER = ("slot01+slot02", "slot03+slot04", "slot05+slot06", "slot07")


def get_bulletin_pair(slot_key: str) -> str:
    sk = str(slot_key or "").strip().lower()
    if sk in ("slot01", "slot02"):
        return "slot01+slot02"
    if sk in ("slot03", "slot04"):
        return "slot03+slot04"
    if sk in ("slot05", "slot06"):
        return "slot05+slot06"
    if sk == "slot07":
        return "slot07"
    return "slot07"


def group_queue_by_bulletin_pair(queue: list[tuple[str, dict]]) -> list[tuple[str, list[tuple[str, dict]]]]:
    buckets: dict[str, list[tuple[str, dict]]] = {p: [] for p in BULLETIN_PAIR_ORDER}
    other: list[tuple[str, dict]] = []
    for mp3_name, item in queue:
        sk = str(item.get("slotKey") or "").strip().lower()
        if sk in ("slot01", "slot02", "slot03", "slot04", "slot05", "slot06", "slot07"):
            buckets[get_bulletin_pair(sk)].append((mp3_name, item))
        else:
            other.append((mp3_name, item))
    grouped = [(p, buckets[p]) for p in BULLETIN_PAIR_ORDER if buckets[p]]
    if other:
        grouped.append(("extras", other))
    return grouped


def save_pair_progress(
    out_dir: Path,
    batch_id: str,
    completed_pairs: list[str],
    active_pair: str,
    completed_files: list[str],
    total_files: int,
    hf_api=None,
    hf_repo_id: str = "",
    hf_prefix: str = "",
) -> Path:
    progress_path = out_dir / "_batch_pair_progress.json"
    payload = {
        "batch_id": batch_id,
        "completedPairs": completed_pairs,
        "activePair": active_pair,
        "completedFilesCount": len(completed_files),
        "totalFilesCount": int(total_files),
        "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    progress_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    if hf_api and hf_repo_id and batch_id:
        try:
            hf_api.upload_file(
                path_or_fileobj=str(progress_path),
                path_in_repo=f"{hf_prefix}completed/{batch_id}/_batch_pair_progress.json",
                repo_id=hf_repo_id,
                repo_type="dataset",
            )
        except Exception as exc:
            print(f"[Pair Checkpoint] HF upload skipped: {exc}")
    return progress_path


def build_synth_queue(data: dict) -> list[tuple[str, dict]]:
    stories = data.get("stories") or []
    shorts = data.get("shorts") or []
    queue: list[tuple[str, dict]] = []
    for idx, st in enumerate(stories, 1):
        if st.get("reuseExistingClip") or st.get("isOldClip"):
            # Do not re-synthesize audio for already-pooled old clips
            continue
        sid = str(st.get("story_id") or "").strip()
        if sid and not sid.isdigit():
            queue.append((f"{sid}.mp3", st))
        else:
            queue.append((f"story_{idx:02d}.mp3", st))
    for s_idx, sh in enumerate(shorts, 1):
        sid = str(sh.get("story_id") or sh.get("id") or "").strip()
        out_name = str(sh.get("outName") or (f"{sid}.mp3" if sid else f"short_{s_idx:02d}.mp3"))
        queue.append((out_name, sh))
    return queue


def should_publish_completed_latest(queue_len: int, failed_items: list[dict]) -> bool:
    """Upload guard: never overwrite completed/latest if queue is empty or any item failed."""
    return queue_len > 0 and len(failed_items) == 0


def build_anchor_master_filter(atempo: float = 1.0, apply_atempo: bool = False) -> str:
    """Broadcast-quality news-anchor FFmpeg mastering chain (60Hz cleanup, 125Hz warmth, compression, loudnorm)."""
    filters = [
        "highpass=f=60",
        "equalizer=f=125:t=q:w=1.2:g=2.5",
        "acompressor=threshold=-18dB:ratio=3:attack=10:release=120:makeup=2",
        "loudnorm=I=-16:TP=-1.5:LRA=11",
        "alimiter=limit=0.95",
        "silenceremove=stop_periods=-1:stop_duration=0.28:stop_threshold=-52dB",
        "apad=pad_dur=0.55",
    ]
    if apply_atempo and abs(float(atempo) - 1.0) > 1e-3:
        filters.insert(0, f"atempo={float(atempo)}")
    return ",".join(filters)


def patch_model_infer_process(model, nfe_step: int, speed: float | None = None) -> bool:
    """Wrap infer_process in both model's own module and f5_tts.infer.utils_infer so nfe_step and speed reach infer_process."""
    import functools
    import sys

    patched = False
    target_modules = []
    model_mod_name = getattr(type(model), "__module__", None)
    if model_mod_name and model_mod_name in sys.modules:
        target_modules.append(sys.modules[model_mod_name])
    utils_mod = sys.modules.get("f5_tts.infer.utils_infer")
    if utils_mod is not None and utils_mod not in target_modules:
        target_modules.append(utils_mod)

    for mod in target_modules:
        orig_fn = getattr(mod, "infer_process", None)
        if not callable(orig_fn):
            continue
        if getattr(orig_fn, "_ny_patched_sig", None) == (nfe_step, speed):
            patched = True
            continue
        base_fn = getattr(orig_fn, "_ny_orig_fn", orig_fn)

        logged_call = {"done": False}

        @functools.wraps(base_fn)
        def _wrapped_infer(*args, _orig=base_fn, _nfe=nfe_step, _speed=speed, _logged=logged_call, **kwargs):
            kwargs.setdefault("nfe_step", _nfe)
            if _speed is not None:
                kwargs.setdefault("speed", _speed)
            if not _logged["done"]:
                print(f"[IndicF5] infer_process reached model with nfe_step={kwargs.get('nfe_step')}, speed={kwargs.get('speed')}")
                _logged["done"] = True
            return _orig(*args, **kwargs)

        _wrapped_infer._ny_patched_sig = (nfe_step, speed)
        _wrapped_infer._ny_orig_fn = base_fn
        setattr(mod, "infer_process", _wrapped_infer)
        patched = True
    return patched


def run_batch_synthesis(
    stories_data: dict,
    out_dir: Path,
    ref_cache_dir: Path,
    ref_roots: list[Path],
    ref_texts: dict[str, str],
    hf_token: str,
    batch_id: str,
    hf_api=None,
    hf_repo_id: str = "",
    hf_prefix: str = "",
    max_runtime_sec: int = 8 * 3600,
    source_label: str = "gpu",
    nfe_step: int = 16,
    speed: float | None = None,
    apply_atempo: bool | None = None,
    force_regen_files: set[str] | None = None,
    seed: int | None = None,
    sentence_pause_ms: int | None = None,
) -> dict:
    import numpy as np
    import torch
    from scipy.io import wavfile
    from transformers import AutoModel

    if not str(batch_id or "").strip():
        raise RuntimeError("run_batch_synthesis: batch_id is strictly required")
    synth_queue = build_synth_queue(stories_data)
    if not synth_queue:
        raise RuntimeError("Synthesis queue is empty (0 stories and 0 shorts).")
    grouped_pairs = group_queue_by_bulletin_pair(synth_queue)
    completed_pairs: list[str] = []

    # Always clear reference cache on every run
    shutil.rmtree(ref_cache_dir, ignore_errors=True)
    ref_cache_dir.mkdir(parents=True, exist_ok=True)
    out_dir.mkdir(parents=True, exist_ok=True)

    regen_set = set(force_regen_files or (stories_data.get("forceRegenFiles") or []))

    # Resume support: pull already-completed valid MP3s for THIS batch_id from HF (skipping rejected files)
    if hf_api and hf_repo_id and batch_id:
        try:
            from huggingface_hub import hf_hub_download
            repo_files = hf_api.list_repo_files(repo_id=hf_repo_id, repo_type="dataset")
            prefix = f"{hf_prefix}completed/{batch_id}/"
            for rf in repo_files:
                if rf.startswith(prefix) and rf.endswith(".mp3"):
                    fname = Path(rf).name
                    if fname in regen_set:
                        print(f"[Regen] Ignoring cached rejected {fname} on HF.")
                        continue
                    dest = out_dir / fname
                    if not (dest.is_file() and dest.stat().st_size > 5120):
                        dl = hf_hub_download(repo_id=hf_repo_id, filename=rf, repo_type="dataset", token=hf_token)
                        dest.write_bytes(Path(dl).read_bytes())
                        print(f"[Resume] Restored {dest.name} from HF {prefix}")
        except Exception as exc:
            print(f"[Resume] HF restore skipped: {exc}")

    # Validate all needed reference transcripts BEFORE loading the GPU model
    needed_emotions = {str(item.get("emotion", "normal")).strip().lower() for _, item in synth_queue}
    for em in needed_emotions:
        wav_path = resolve_voice_ref(em, ref_roots)
        get_ref_transcript(wav_path, ref_texts)

    device = "cuda:0" if torch.cuda.is_available() else "cpu"
    print(f"Loading {INDICF5_MODEL_ID} on {device} for {len(synth_queue)} items (batch_id={batch_id})...")
    model = AutoModel.from_pretrained(
        INDICF5_MODEL_ID,
        trust_remote_code=True,
        token=hf_token or None,
        torch_dtype=torch.float32,
        low_cpu_mem_usage=False,
        device_map=None,
    )
    if device.startswith("cuda") and hasattr(model, "to"):
        model = model.to(device)
    tts_speed = float(speed if speed is not None else (os.getenv("TTS_SPEED", str(DEFAULT_TTS_SPEED)) or DEFAULT_TTS_SPEED))
    use_atempo = bool(apply_atempo) if apply_atempo is not None else (os.getenv("APPLY_ATEMPO", "").strip() in {"1", "true", "yes"})
    patched_infer = patch_model_infer_process(model, nfe_step, speed=tts_speed)
    call_params = inspect.signature(model.__call__).parameters
    supports_nfe_step = "nfe_step" in call_params
    supports_speed = "speed" in call_params
    eff_seed = DEFAULT_TTS_SEED if seed is None else int(seed)
    pause_ms = DEFAULT_SENTENCE_PAUSE_MS if sentence_pause_ms is None else max(0, int(sentence_pause_ms))
    print(f"[IndicF5] nfe_step={nfe_step}, speed={tts_speed}, seed={eff_seed}, sentence_pause_ms={pause_ms}, apply_atempo=False (direct_nfe={supports_nfe_step}, direct_speed={supports_speed}, infer_process_patched={patched_infer})")

    start_ts = time.time()
    succeeded: list[str] = []
    skipped_existing: list[str] = []
    failed_items: list[dict] = []
    item_locks: dict[str, dict] = {}

    def _record_lock(fname: str, st: dict, mp3_file: Path):
        import hashlib
        sid = str(st.get("story_id") or st.get("id") or fname)
        sha = hashlib.sha256(mp3_file.read_bytes()).hexdigest() if mp3_file.is_file() else ""
        item_locks[fname] = {
            "story_id": sid,
            "audio_lock_id": f"{batch_id}__{sid}",
            "sha256": sha,
        }

    for idx, (mp3_name, story) in enumerate(synth_queue, 1):
        mp3_out = out_dir / mp3_name
        if mp3_name not in regen_set and mp3_out.is_file() and mp3_out.stat().st_size > 5120:
            skipped_existing.append(mp3_name)
            _record_lock(mp3_name, story, mp3_out)
            print(f"[{idx}/{len(synth_queue)}] Skipping already completed {mp3_name}")
            continue

        if time.time() - start_ts > max_runtime_sec:
            msg = f"Wall-clock safety limit ({max_runtime_sec}s) reached; stopping cleanly to preserve partial progress."
            print(f"⚠️ {msg}")
            failed_items.append({"file": mp3_name, "error": msg})
            break

        try:
            emotion = "normal"
            raw_ref = resolve_voice_ref(emotion, ref_roots)
            ref_text = get_ref_transcript(raw_ref, ref_texts)
            ref_wav = prepare_ref_clip(raw_ref, "normal", ref_cache_dir)
            text = story.get("anchorScript") or story.get("script") or story.get("headline") or ""
            chunks = chunk_hindi(text)
            parts = []
            target_sr = 24000

            for c_i, chk in enumerate(chunks):
                print(f"  [{mp3_name}] [Chunk {c_i + 1}/{len(chunks)}] ({len(chk)} chars): {chk}")
                best_arr = None
                last_reason = ""
                for attempt in range(3):
                    chunk_seed = eff_seed + attempt
                    torch.manual_seed(chunk_seed)
                    if device.startswith("cuda"):
                        torch.cuda.manual_seed_all(chunk_seed)
                    call_kwargs = {"ref_audio_path": str(ref_wav), "ref_text": ref_text}
                    if supports_nfe_step:
                        call_kwargs["nfe_step"] = nfe_step
                    if supports_speed:
                        call_kwargs["speed"] = tts_speed
                    audio_out = model(chk, **call_kwargs)
                    if isinstance(audio_out, tuple):
                        arr, sr = audio_out[0], int(audio_out[1])
                        target_sr = sr
                    else:
                        arr = audio_out
                    if hasattr(arr, "detach"):
                        arr = arr.detach().cpu().numpy()
                    f_arr = np.asarray(arr, dtype=np.float32).squeeze()
                    if f_arr.ndim > 1:
                        f_arr = f_arr[:, 0]
                    if f_arr.dtype == np.int16 or np.max(np.abs(f_arr)) > 1.5:
                        f_arr = f_arr / 32768.0
                    bad, reason = is_bad_audio_chunk(f_arr, target_sr, chk)
                    best_arr = f_arr
                    last_reason = reason
                    del audio_out, arr
                    if not bad:
                        break
                    print(f"  ⚠️ [{mp3_name}] Bad chunk {c_i + 1}/{len(chunks)} ({reason}), regenerating (attempt {attempt + 1}/3)...")
                if last_reason != "ok":
                    print(f"  ⚠️ [{mp3_name}] Chunk {c_i + 1}/{len(chunks)} kept after retries ({last_reason}).")
                parts.append(best_arr)
                if c_i < len(chunks) - 1 and pause_ms > 0:
                    parts.append(np.zeros(int(target_sr * pause_ms / 1000.0), dtype=np.float32))
                del best_arr

            joined_wav = out_dir / f"_joined_{idx}.wav"
            concat_arr = np.clip(np.concatenate(parts), -0.99, 0.99)
            wavfile.write(str(joined_wav), target_sr, (concat_arr * 32767.0).astype(np.int16))
            del parts, concat_arr

            af = build_anchor_master_filter(atempo=1.0, apply_atempo=False)
            subprocess.run(
                ["ffmpeg", "-y", "-i", str(joined_wav), "-af", af, "-ar", "44100", "-ac", "2", "-b:a", "128k", str(mp3_out)],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            joined_wav.unlink(missing_ok=True)
            dur_s = get_audio_duration(mp3_out)
            succeeded.append(mp3_name)
            _record_lock(mp3_name, story, mp3_out)
            print(f"[{idx}/{len(synth_queue)}] Generated {mp3_name} ({dur_s:.2f}s, emotion={emotion}, ref={raw_ref.name})")

            if hf_api and hf_repo_id and batch_id:
                hf_api.upload_file(
                    path_or_fileobj=str(mp3_out),
                    path_in_repo=f"{hf_prefix}completed/{batch_id}/{mp3_name}",
                    repo_id=hf_repo_id,
                    repo_type="dataset",
                )
        except Exception as exc:
            print(f"ERROR on {mp3_name}: {exc}")
            failed_items.append({"file": mp3_name, "error": str(exc)})
        finally:
            gc.collect()
            if device.startswith("cuda"):
                torch.cuda.empty_cache()

    meta_out = {
        "batch_id": batch_id,
        "istDate": stories_data.get("istDate", ""),
        "session": stories_data.get("session", "daily"),
        "model": INDICF5_MODEL_ID,
        "indicf5_commit": INDICF5_COMMIT,
        "source": source_label,
        "expectedCount": int(len(synth_queue)),
        "completedCount": int(len(succeeded) + len(skipped_existing)),
        "items": item_locks,
        "failedItems": failed_items,
    }
    meta_path = out_dir / "_batch_meta.json"
    meta_path.write_text(json.dumps(meta_out, indent=2, ensure_ascii=False), encoding="utf-8")

    manifest_obj = stories_data.get("manifest")
    if isinstance(manifest_obj, dict) and isinstance(manifest_obj.get("items"), dict):
        for fname, info in item_locks.items():
            sid = str(info.get("story_id") or "")
            if sid in manifest_obj["items"] and info.get("sha256"):
                manifest_obj["items"][sid]["audio_hash"] = info["sha256"]
                manifest_obj["items"][sid]["status"] = "audio_ready"
        manifest_obj["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        (out_dir / "manifest.json").write_text(json.dumps(manifest_obj, indent=2, ensure_ascii=False), encoding="utf-8")

    if should_publish_completed_latest(len(synth_queue), failed_items) and hf_api and hf_repo_id:
        for pair_name, _pair_items in grouped_pairs:
            if pair_name not in completed_pairs:
                completed_pairs.append(pair_name)
        save_pair_progress(
            out_dir, batch_id, completed_pairs, "",
            list(succeeded) + list(skipped_existing), len(synth_queue),
            hf_api=hf_api, hf_repo_id=hf_repo_id, hf_prefix=hf_prefix,
        )
        hf_api.upload_folder(
            folder_path=str(out_dir),
            path_in_repo=f"{hf_prefix}completed/{batch_id}",
            repo_id=hf_repo_id,
            repo_type="dataset",
            delete_patterns=["*.mp3", "_batch_meta.json", "manifest.json"],
        )
        print(f"✅ All {len(synth_queue)}/{len(synth_queue)} audio files uploaded strictly to {hf_repo_id}/{hf_prefix}completed/{batch_id}")
    elif failed_items:
        print(f"❌ Upload to completed/{batch_id} BLOCKED: {len(failed_items)} item(s) failed -> {failed_items}")

    return meta_out
