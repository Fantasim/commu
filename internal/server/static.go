package server

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"sort"
	"strconv"
	"strings"
)

// staticFile is one embedded frontend file, ready to send: its bytes, a gzip copy when that is smaller, and an ETag.
type staticFile struct {
	body  []byte
	gz    []byte
	etag  string
	ctype string
	cache string
	web   string // only on versionFile: the fingerprint it carries
}

// versionFile is made at startup: `export const WEB = "<fingerprint of every other frontend file>"`. /api/state gives
// the same value, so a page running older code (a stale cache) can tell and offer Update (PROTOCOL.md 6.1).
const versionFile = "js/version.js"

// webFingerprint hashes every file's name and bytes, in name order.
func webFingerprint(files map[string]*staticFile) string {
	names := make([]string, 0, len(files))
	for n := range files {
		names = append(names, n)
	}
	sort.Strings(names)
	h := sha256.New()
	for _, n := range names {
		h.Write([]byte(n))
		h.Write([]byte{0})
		h.Write(files[n].body)
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil)[:8])
}

// compressible lists the text types worth gzipping (pictures and videos are already compressed).
var compressible = map[string]bool{
	".html": true, ".css": true, ".js": true, ".mjs": true, ".json": true, ".svg": true, ".webmanifest": true, ".txt": true,
}

// loadStatic reads the whole embedded frontend once: files are small (about 1 MB in all), so they are kept in
// memory with a gzip copy made at the best level, instead of compressing on every request.
//
// index.html also gets a <link rel="modulepreload"> for every script module, so a phone asks for all of them at once
// instead of discovering them import by import (one round trip per level of imports).
func loadStatic(root fs.FS) (map[string]*staticFile, error) {
	files := map[string]*staticFile{}
	var modules []string
	err := fs.WalkDir(root, ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		b, err := fs.ReadFile(root, name)
		if err != nil {
			return fmt.Errorf("read %s: %w", name, err)
		}
		files[name] = &staticFile{body: b}
		if strings.HasPrefix(name, "js/") && strings.HasSuffix(name, ".js") && name != "js/sw.js" && name != "js/textsize.js" {
			modules = append(modules, name)
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("load frontend: %w", err)
	}
	addStillStickers(files)
	web := webFingerprint(files)
	files[versionFile] = &staticFile{body: []byte(`export const WEB = "` + web + `";` + "\n"), web: web}
	modules = append(modules, versionFile)
	if idx, ok := files["index.html"]; ok && len(modules) > 0 {
		sort.Strings(modules)
		var links strings.Builder
		for _, m := range modules {
			links.WriteString(`<link rel="modulepreload" href="/` + m + `">` + "\n")
		}
		idx.body = bytes.Replace(idx.body, []byte("</head>"), []byte(links.String()+"</head>"), 1)
	}
	for name, f := range files {
		ext := path.Ext(name)
		f.ctype = mime.TypeByExtension(ext)
		switch ext {
		case ".webmanifest":
			f.ctype = "application/manifest+json"
		case ".js", ".mjs":
			f.ctype = "text/javascript; charset=utf-8"
		case "":
			f.ctype = "application/octet-stream"
		}
		if f.ctype == "" {
			f.ctype = http.DetectContentType(f.body)
		}
		sum := sha256.Sum256(f.body)
		f.etag = `"` + hex.EncodeToString(sum[:8]) + `"`
		// The app's own code and pages are checked on every visit (a tiny 304 when unchanged), so a deploy shows at
		// once; stickers and icons rarely change and are kept for a day.
		f.cache = "no-cache"
		if strings.HasPrefix(name, "stickers/") || strings.HasPrefix(name, "icons/") {
			f.cache = "public, max-age=86400"
		}
		if compressible[ext] && len(f.body) > 512 {
			var buf bytes.Buffer
			zw, _ := gzip.NewWriterLevel(&buf, gzip.BestCompression)
			_, _ = zw.Write(f.body)
			_ = zw.Close()
			if buf.Len() < len(f.body)*9/10 {
				f.gz = buf.Bytes()
			}
		}
	}
	return files, nil
}

// stillStyle stops every animation inside a sticker. It wins over the sticker's own rules (they are not !important).
const stillStyle = "<style>*{animation:none!important}</style></svg>"

// addStillStickers adds stickers/still/<id>.svg next to every stickers/<id>.svg: the same picture, standing still.
// The picker shows a hundred stickers at once; a phone redrawing a hundred moving pictures on every frame is what
// made it stutter. Still copies cost nothing to show, and the moving one plays where it matters (in the chat).
func addStillStickers(files map[string]*staticFile) {
	for name, f := range files {
		dir, base := path.Split(name)
		if dir != "stickers/" || path.Ext(base) != ".svg" {
			continue
		}
		i := bytes.LastIndex(f.body, []byte("</svg>"))
		if i < 0 {
			continue
		}
		body := make([]byte, 0, len(f.body)+len(stillStyle))
		body = append(append(body, f.body[:i]...), stillStyle...)
		body = append(body, f.body[i+len("</svg>"):]...)
		files["stickers/still/"+base] = &staticFile{body: body}
	}
}

// acceptsGzip reports whether the client takes gzip (and has not refused it with q=0).
func acceptsGzip(r *http.Request) bool {
	for _, part := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
		name, params, _ := strings.Cut(strings.TrimSpace(part), ";")
		if strings.EqualFold(strings.TrimSpace(name), "gzip") {
			params = strings.ReplaceAll(strings.TrimSpace(params), " ", "")
			return params != "q=0" && params != "q=0.0" && params != "q=0.00" && params != "q=0.000"
		}
	}
	return false
}

// etagMatches handles If-None-Match, including a list and W/ prefixes.
func etagMatches(header, etag string) bool {
	for _, t := range strings.Split(header, ",") {
		t = strings.TrimPrefix(strings.TrimSpace(t), "W/")
		if t == etag || t == "*" {
			return true
		}
	}
	return false
}

func (s *Server) serveStatic(w http.ResponseWriter, r *http.Request, name string, f *staticFile) {
	h := w.Header()
	h.Set("Cache-Control", f.cache)
	h.Set("ETag", f.etag)
	h.Set("Content-Type", f.ctype)
	if f.gz != nil {
		h.Set("Vary", "Accept-Encoding")
	}
	if etagMatches(r.Header.Get("If-None-Match"), f.etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	body := f.body
	if f.gz != nil && acceptsGzip(r) {
		body = f.gz
		h.Set("Content-Encoding", "gzip")
	}
	h.Set("Content-Length", strconv.Itoa(len(body)))
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write(body)
}
