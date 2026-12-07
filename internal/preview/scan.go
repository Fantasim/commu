package preview

import (
	"bytes"
	"html"
	"strings"
	"unicode"
	"unicode/utf8"
)

// maxRawField caps how many bytes of one raw value are processed; far more than the
// trimmed output needs.
const maxRawField = 4096

// wantedMeta lists the <meta> keys the scanner keeps.
var wantedMeta = map[string]bool{
	"og:title":            true,
	"og:description":      true,
	"og:site_name":        true,
	"og:image":            true,
	"og:image:secure_url": true,
	"og:image:url":        true,
	"twitter:title":       true,
	"twitter:description": true,
	"twitter:image":       true,
	"twitter:image:src":   true,
	"twitter:card":        true,
	"og:type":             true,
	"og:image:width":      true,
	"article:author":      true,
	"author":              true,
	"description":         true,
}

// headInfo is what the scanner found, still raw (escaped, possibly not UTF-8).
type headInfo struct {
	title    string
	hasTitle bool
	meta     map[string]string
	oembed   string // href of the first <link rel="alternate" type="application/json+oembed">
}

// first returns the first non-empty cleaned value among keys.
func (h *headInfo) first(max int, keys ...string) string {
	for _, k := range keys {
		raw := h.meta[k]
		if k == "<title>" {
			raw = h.title
		}
		if s := clean(raw, max); s != "" {
			return s
		}
	}
	return ""
}

// imageURL returns the raw preferred image reference, unescaped and trimmed.
func (h *headInfo) imageURL() string {
	for _, k := range []string{"og:image:secure_url", "og:image", "og:image:url", "twitter:image", "twitter:image:src"} {
		raw := h.meta[k]
		if len(raw) > maxURLLen*2 {
			continue
		}
		if s := strings.TrimSpace(html.UnescapeString(raw)); s != "" {
			return s
		}
	}
	return ""
}

// scanHead walks the document once, left to right, and collects <title> and the wanted
// <meta> tags. Every step advances, and every search either moves past what it found or
// ends the scan, so the work is linear in the input whatever its shape.
func scanHead(doc []byte) headInfo {
	h := headInfo{meta: map[string]string{}}
	lower := asciiLower(doc)
	n := len(doc)
	i := 0
	for i < n {
		k := bytes.IndexByte(lower[i:], '<')
		if k < 0 {
			break
		}
		i += k
		if i+1 >= n {
			break
		}
		c := lower[i+1]
		switch {
		case bytes.HasPrefix(lower[i:], []byte("<!--")):
			e := bytes.Index(lower[i+4:], []byte("-->"))
			if e < 0 {
				return h
			}
			i += 4 + e + 3
		case c == '!' || c == '?':
			e := bytes.IndexByte(lower[i+2:], '>')
			if e < 0 {
				return h
			}
			i += 2 + e + 1
		case c == '/':
			name, j := tagName(lower, i+2)
			if string(name) == "head" {
				return h
			}
			e := bytes.IndexByte(lower[j:], '>')
			if e < 0 {
				return h
			}
			i = j + e + 1
		case c >= 'a' && c <= 'z':
			name, j := tagName(lower, i+1)
			a, end := scanAttrs(doc, lower, j)
			i = end
			switch string(name) {
			case "body":
				return h
			case "meta":
				h.addMeta(a)
			case "link":
				h.addLink(a)
			case "title", "script", "style", "template", "textarea":
				closing := append([]byte("</"), name...)
				e := bytes.Index(lower[i:], closing)
				if e < 0 {
					return h
				}
				if string(name) == "title" && !h.hasTitle {
					h.title = rawField(doc[i : i+e])
					h.hasTitle = true
				}
				i += e
			}
		default:
			i++
		}
	}
	return h
}

func (h *headInfo) addMeta(a attrs) {
	key := strings.TrimSpace(a.property)
	if key == "" {
		key = strings.TrimSpace(a.name)
	}
	key = strings.ToLower(key)
	if !wantedMeta[key] || strings.TrimSpace(a.content) == "" {
		return
	}
	if _, seen := h.meta[key]; !seen {
		h.meta[key] = a.content
	}
}

// addLink keeps the first JSON oEmbed discovery link.
func (h *headInfo) addLink(a attrs) {
	if h.oembed != "" || strings.TrimSpace(a.href) == "" {
		return
	}
	if !strings.EqualFold(strings.TrimSpace(a.typ), "application/json+oembed") {
		return
	}
	for _, r := range strings.Fields(strings.ToLower(a.rel)) {
		if r == "alternate" {
			h.oembed = a.href
			return
		}
	}
}

// oembedURL returns the raw oEmbed discovery link, unescaped and trimmed.
func (h *headInfo) oembedURL() string {
	if len(h.oembed) > maxURLLen*2 {
		return ""
	}
	return strings.TrimSpace(html.UnescapeString(h.oembed))
}

// attrs holds the attributes the scanner cares about, raw and from the original bytes.
type attrs struct {
	property, name, content string
	rel, typ, href          string
	hasProperty, hasName    bool
	hasContent              bool
	hasRel, hasType, hasRef bool
}

// tagName reads a tag name starting at i in the lowered document.
func tagName(lower []byte, i int) ([]byte, int) {
	j := i
	for j < len(lower) {
		c := lower[j]
		if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == ':' || c == '_' {
			j++
			continue
		}
		break
	}
	return lower[i:j], j
}

func isSpace(c byte) bool {
	return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f'
}

// scanAttrs parses attributes from i up to the closing '>' and returns the position just
// after it (or the end of the document when there is none).
func scanAttrs(doc, lower []byte, i int) (attrs, int) {
	var a attrs
	n := len(doc)
	for i < n {
		c := lower[i]
		if isSpace(c) || c == '/' {
			i++
			continue
		}
		if c == '>' {
			return a, i + 1
		}
		// Attribute name: up to whitespace, '/', '>' or '='; a leading '=' belongs to it.
		start := i
		i++
		for i < n && !isSpace(lower[i]) && lower[i] != '/' && lower[i] != '>' && lower[i] != '=' {
			i++
		}
		name := lower[start:i]
		for i < n && isSpace(lower[i]) {
			i++
		}
		if i >= n || lower[i] != '=' {
			continue
		}
		i++
		for i < n && isSpace(lower[i]) {
			i++
		}
		if i >= n {
			break
		}
		var val []byte
		if q := doc[i]; q == '"' || q == '\'' {
			e := bytes.IndexByte(doc[i+1:], q)
			if e < 0 {
				return a, n
			}
			val = doc[i+1 : i+1+e]
			i += 1 + e + 1
		} else {
			vs := i
			for i < n && !isSpace(doc[i]) && doc[i] != '>' {
				i++
			}
			val = doc[vs:i]
		}
		switch string(name) {
		case "property":
			if !a.hasProperty {
				a.property, a.hasProperty = rawField(val), true
			}
		case "name":
			if !a.hasName {
				a.name, a.hasName = rawField(val), true
			}
		case "content":
			if !a.hasContent {
				a.content, a.hasContent = rawField(val), true
			}
		case "rel":
			if !a.hasRel {
				a.rel, a.hasRel = rawField(val), true
			}
		case "type":
			if !a.hasType {
				a.typ, a.hasType = rawField(val), true
			}
		case "href":
			if !a.hasRef {
				a.href, a.hasRef = rawField(val), true
			}
		}
	}
	return a, n
}

// rawField copies at most maxRawField bytes, cut on a UTF-8 boundary when possible.
func rawField(b []byte) string {
	if len(b) > maxRawField {
		cut := maxRawField
		for k := 0; k < 4 && cut > 0 && !utf8.RuneStart(b[cut]); k++ {
			cut--
		}
		b = b[:cut]
	}
	return string(b)
}

// asciiLower lowers ASCII letters only, so offsets stay identical to the original.
func asciiLower(b []byte) []byte {
	out := make([]byte, len(b))
	for i, c := range b {
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		out[i] = c
	}
	return out
}

// cp1252High maps bytes 0x80-0x9F of Windows-1252; zero means "same code point".
var cp1252High = [32]rune{
	0x20AC, 0, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021,
	0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0, 0x017D, 0,
	0, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
	0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0, 0x017E, 0x0178,
}

// decodeLegacy reads text that is not valid UTF-8 as Windows-1252 (a superset of
// Latin-1), the usual encoding of older European pages.
func decodeLegacy(s string) string {
	var b strings.Builder
	b.Grow(len(s) * 2)
	for i := 0; i < len(s); i++ {
		c := s[i]
		r := rune(c)
		if c >= 0x80 && c <= 0x9F && cp1252High[c-0x80] != 0 {
			r = cp1252High[c-0x80]
		}
		b.WriteRune(r)
	}
	return b.String()
}

// isBidiControl reports the invisible direction overrides that can disguise text.
func isBidiControl(r rune) bool {
	return r == 0x200E || r == 0x200F || (r >= 0x202A && r <= 0x202E) || (r >= 0x2066 && r <= 0x2069)
}

// clean turns a raw value into display text: fixes the encoding, unescapes entities,
// drops control characters, collapses whitespace and trims to max runes.
func clean(raw string, max int) string {
	if raw == "" {
		return ""
	}
	if !utf8.ValidString(raw) {
		raw = decodeLegacy(raw)
	}
	s := html.UnescapeString(raw)
	var b strings.Builder
	b.Grow(len(s))
	space := false
	for _, r := range s {
		if isBidiControl(r) {
			continue
		}
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			space = true
			continue
		}
		if space && b.Len() > 0 {
			b.WriteByte(' ')
		}
		space = false
		b.WriteRune(r)
	}
	return truncate(b.String(), max)
}

// cleanText is clean for multi-line text that is already unescaped (a post body): line
// breaks are kept (at most one blank line in a row), other whitespace and control
// characters collapse to one space, direction overrides are dropped.
func cleanText(s string, max int) string {
	if s == "" {
		return ""
	}
	if !utf8.ValidString(s) {
		s = strings.ToValidUTF8(s, "�")
	}
	var b strings.Builder
	b.Grow(len(s))
	space, newlines := false, 0
	for _, r := range s {
		switch {
		case isBidiControl(r):
			continue
		case r == '\n' || r == ' ' || r == ' ':
			newlines++
			space = false
			continue
		case r == '\r':
			continue
		case unicode.IsSpace(r) || unicode.IsControl(r):
			space = true
			continue
		}
		if b.Len() > 0 {
			switch {
			case newlines > 0:
				b.WriteString(strings.Repeat("\n", min(newlines, 2)))
			case space:
				b.WriteByte(' ')
			}
		}
		space, newlines = false, 0
		b.WriteRune(r)
	}
	return truncate(b.String(), max)
}

// truncate keeps at most max runes, ending with "…" when it had to cut.
func truncate(s string, max int) string {
	if utf8.RuneCountInString(s) <= max {
		return s
	}
	count := 0
	for i := range s {
		if count == max-1 {
			return strings.TrimRightFunc(s[:i], unicode.IsSpace) + "…"
		}
		count++
	}
	return s
}
