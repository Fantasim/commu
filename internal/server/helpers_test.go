package server

import (
	"context"
	"strconv"
)

func nil2ctx() context.Context { return context.Background() }

func itoa(n int64) string { return strconv.FormatInt(n, 10) }
