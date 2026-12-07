// Package web embeds the browser client.
package web

import (
	"embed"
	"io/fs"
)

//go:embed all:public
var files embed.FS

// FS returns the client files rooted at the folder that holds index.html.
func FS() (fs.FS, error) { return fs.Sub(files, "public") }
