(function (global) {
  "use strict";

  // Words printed on the band as labels, never part of a patient's name.
  const LABEL_WORDS = [
    "ward",
    "หอผู้ป่วย",
    "ชื่อ",
    "นามสกุล",
    "สกุล",
    "แพ้ยา",
    "อายุ",
    "เตียง",
    "hn",
    "an",
    "vn",
    "วันเกิด",
    "วดป",
    "เพศ",
    "แพทย์",
    "ห้อง"
  ];

  // Written as they look once dots have been flattened to spaces, because "ด.ช." and "ด ช"
  // are the same title and OCR returns either one.
  const NAME_PREFIXES = [
    "เด็กชาย",
    "เด็กหญิง",
    "นางสาว",
    "บุตรของ",
    "ทารก",
    "นาย",
    "นาง",
    "ด ช",
    "ด ญ",
    "น ส"
  ];

  const THAI_MONTHS = {
    "ม.ค.": 1, มกราคม: 1,
    "ก.พ.": 2, กุมภาพันธ์: 2,
    "มี.ค.": 3, มีนาคม: 3,
    "เม.ย.": 4, เมษายน: 4,
    "พ.ค.": 5, พฤษภาคม: 5,
    "มิ.ย.": 6, มิถุนายน: 6,
    "ก.ค.": 7, กรกฎาคม: 7,
    "ส.ค.": 8, สิงหาคม: 8,
    "ก.ย.": 9, กันยายน: 9,
    "ต.ค.": 10, ตุลาคม: 10,
    "พ.ย.": 11, พฤศจิกายน: 11,
    "ธ.ค.": 12, ธันวาคม: 12
  };

  function toArabicDigits(text) {
    return String(text ?? "").replace(/[๐-๙]/g, (digit) => String("๐๑๒๓๔๕๖๗๘๙".indexOf(digit)));
  }

  function normalizeLines(text) {
    return toArabicDigits(text)
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter(Boolean);
  }

  function pad(value) {
    return String(value).padStart(2, "0");
  }

  // Thai wards write Buddhist years; 2568 means 2025.
  function toGregorianYear(year) {
    return year > 2400 ? year - 543 : year < 100 ? year + 2000 : year;
  }

  function buildDate(year, month, day) {
    const gregorianYear = toGregorianYear(year);
    if (month < 1 || month > 12 || day < 1 || day > 31) return "";
    const iso = `${gregorianYear}-${pad(month)}-${pad(day)}`;
    const parsed = new Date(`${iso}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime()) || parsed.getUTCDate() !== day) return "";
    return iso;
  }

  function findBirthDate(text) {
    const flat = toArabicDigits(text);

    const isoMatch = flat.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
    if (isoMatch) {
      const iso = buildDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
      if (iso) return iso;
    }

    const dmyMatch = flat.match(/(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})/);
    if (dmyMatch) {
      const iso = buildDate(Number(dmyMatch[3]), Number(dmyMatch[2]), Number(dmyMatch[1]));
      if (iso) return iso;
    }

    const thaiMatch = flat.match(/(\d{1,2})\s*([ก-ฮ]{1,2}\.?[ก-ฮ]?\.?|[ก-๛]+)\s*(\d{2,4})/);
    if (thaiMatch) {
      const month = THAI_MONTHS[thaiMatch[2].trim()];
      if (month) {
        const iso = buildDate(Number(thaiMatch[3]), month, Number(thaiMatch[1]));
        if (iso) return iso;
      }
    }

    return "";
  }

  function findHn(text) {
    const flat = toArabicDigits(text);

    const labelled = flat.match(/(?:HN|hn|Hn)[^0-9]{0,6}(\d[\d-]{4,14})/);
    if (labelled) return labelled[1].replace(/-/g, "");

    // Otherwise the longest standalone run of digits is the hospital number:
    // ages and bed numbers are short, dates are split by separators.
    const candidates = (flat.match(/\d{6,14}/g) || []).filter((value) => {
      const asNumber = Number(value);
      return !(value.length === 8 && asNumber > 19000101 && asNumber < 29991231);
    });
    if (!candidates.length) return "";
    return candidates.sort((a, b) => b.length - a.length)[0];
  }

  function stripLabels(line) {
    let cleaned = line;
    cleaned = cleaned.replace(/\b(?:HN|AN|VN|ward|Ward|WARD)\b\s*[:：.]?\s*/g, " ");
    for (const word of LABEL_WORDS) {
      cleaned = cleaned.replace(new RegExp(`${word}\\s*[:：.]?`, "gi"), " ");
    }
    return cleaned.replace(/[0-9]/g, " ").replace(/[()\[\]{}:：.,\/|_-]+/g, " ").replace(/\s+/g, " ").trim();
  }

  function findName(text) {
    const lines = normalizeLines(text);
    let best = "";

    for (const line of lines) {
      if (!/[ก-๛]/.test(line)) continue;
      const cleaned = stripLabels(line);
      if (!/[ก-๛]/.test(cleaned)) continue;
      if (cleaned.replace(/\s/g, "").length < 4) continue;
      if (cleaned.length > best.length) best = cleaned;
    }

    for (const prefix of NAME_PREFIXES) {
      if (best.startsWith(prefix)) {
        best = best.slice(prefix.length).trim();
        break;
      }
    }

    // A misread title leaves a stray latin fragment in front of the name ("x ในกรอบ");
    // a Thai name never opens with one, so drop leading tokens that carry no Thai letters.
    const tokens = best.split(" ").filter(Boolean);
    while (tokens.length > 1 && !/[ก-๛]/.test(tokens[0])) tokens.shift();

    return tokens.join(" ").trim();
  }

  function parseWristband(text) {
    return {
      hn: findHn(text),
      name: findName(text),
      birthDate: findBirthDate(text)
    };
  }

  const api = { findBirthDate, findHn, findName, parseWristband, toArabicDigits };
  global.Wristband = api;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
