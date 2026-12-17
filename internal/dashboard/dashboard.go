// Package dashboard serves a local web UI over the MCP tools. Every wishlist
// read and write goes through an MCP client session, so the page shows exactly
// what the tools return to Claude.
package dashboard

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/dzungthan01/dzung-personal-shopper/internal/health"
	"github.com/dzungthan01/dzung-personal-shopper/internal/store"
)

//go:embed static
var staticFiles embed.FS

// maxRequestBytes caps a tool call body; the largest real input is a URL and a note.
const maxRequestBytes = 64 << 10

// callTimeout bounds one tool call; check_item and add_item wait on a store's server.
const callTimeout = 45 * time.Second

// Config is what Handler needs.
type Config struct {
	Session      *mcp.ClientSession
	Store        *store.Store
	DatabasePath string
	Version      string
	Demo         bool
	Logger       *slog.Logger
}

// Handler serves the page and a small JSON API. It answers only requests
// addressed to a loopback host, so a web page elsewhere cannot drive it.
func Handler(config Config) (http.Handler, error) {
	if config.Logger == nil {
		config.Logger = slog.New(slog.DiscardHandler)
	}
	static, err := fs.Sub(staticFiles, "static")
	if err != nil {
		return nil, err
	}

	api := &api{config: config}
	mux := http.NewServeMux()
	mux.Handle("GET /", http.FileServerFS(static))
	mux.HandleFunc("GET /api/meta", api.meta)
	mux.HandleFunc("GET /api/tools", api.listTools)
	mux.HandleFunc("POST /api/tools/{name}", api.callTool)
	mux.HandleFunc("GET /api/stats", api.stats)
	return localOnly(mux), nil
}

type api struct {
	config Config
}

type metaResponse struct {
	Version  string `json:"version"`
	Database string `json:"database"`
	Demo     bool   `json:"demo"`
}

func (a *api) meta(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, metaResponse{
		Version: a.config.Version, Database: a.config.DatabasePath, Demo: a.config.Demo,
	})
}

type toolDescription struct {
	Name         string `json:"name"`
	Description  string `json:"description"`
	InputSchema  any    `json:"input_schema"`
	OutputSchema any    `json:"output_schema,omitempty"`
}

func (a *api) listTools(w http.ResponseWriter, r *http.Request) {
	result, err := a.config.Session.ListTools(r.Context(), nil)
	if err != nil {
		writeError(w, http.StatusBadGateway, "list tools: "+err.Error())
		return
	}
	tools := make([]toolDescription, 0, len(result.Tools))
	for _, tool := range result.Tools {
		tools = append(tools, toolDescription{
			Name: tool.Name, Description: tool.Description,
			InputSchema: tool.InputSchema, OutputSchema: tool.OutputSchema,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"tools": tools})
}

// callResponse reports a tool call. A tool that refuses its input is ok=false
// with HTTP 200: the call worked, the tool said no, and Error says why.
type callResponse struct {
	Tool       string  `json:"tool"`
	OK         bool    `json:"ok"`
	Result     any     `json:"result,omitempty"`
	Error      string  `json:"error,omitempty"`
	DurationMS float64 `json:"duration_ms"`
}

func (a *api) callTool(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
		// Also forces a CORS preflight for cross-site fetches, which this server never grants.
		writeError(w, http.StatusUnsupportedMediaType, "Content-Type must be application/json")
		return
	}

	arguments := map[string]any{}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxRequestBytes))
	decoder.UseNumber()
	if err := decoder.Decode(&arguments); err != nil && !errors.Is(err, io.EOF) {
		writeError(w, http.StatusBadRequest, "body must be a JSON object of tool arguments: "+err.Error())
		return
	}

	known, err := a.toolExists(r.Context(), name)
	if err != nil {
		writeError(w, http.StatusBadGateway, "list tools: "+err.Error())
		return
	}
	if !known {
		writeError(w, http.StatusNotFound, "no tool named "+name)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), callTimeout)
	defer cancel()
	started := time.Now()
	result, err := a.config.Session.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: arguments})
	response := callResponse{Tool: name, DurationMS: float64(time.Since(started).Microseconds()) / 1000}
	if err != nil {
		response.Error = err.Error()
		writeJSON(w, http.StatusBadGateway, response)
		return
	}

	response.OK = !result.IsError
	response.Result = result.StructuredContent
	if result.IsError {
		response.Error = contentText(result.Content)
	}
	a.config.Logger.Info("dashboard tool call", "tool", name, "ok", response.OK, "duration_ms", response.DurationMS)
	writeJSON(w, http.StatusOK, response)
}

func (a *api) toolExists(ctx context.Context, name string) (bool, error) {
	result, err := a.config.Session.ListTools(ctx, nil)
	if err != nil {
		return false, err
	}
	for _, tool := range result.Tools {
		if tool.Name == name {
			return true, nil
		}
	}
	return false, nil
}

// stats is not an MCP tool: it is the same report the stats subcommand prints.
func (a *api) stats(w http.ResponseWriter, r *http.Request) {
	stats, err := health.Collect(r.Context(), a.config.Store, a.config.DatabasePath, time.Now().UTC())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, stats)
}

func contentText(content []mcp.Content) string {
	var parts []string
	for _, item := range content {
		if text, ok := item.(*mcp.TextContent); ok {
			parts = append(parts, text.Text)
		}
	}
	return strings.Join(parts, "\n")
}

// localOnly rejects requests whose Host is not loopback, which defeats DNS
// rebinding, and cross-origin writes, which defeats a page posting a form here.
func localOnly(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !IsLoopbackHost(r.Host) {
			http.Error(w, "dashboard only answers on localhost", http.StatusForbidden)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			if origin := r.Header.Get("Origin"); origin != "" && origin != "http://"+r.Host {
				http.Error(w, "cross-origin request refused", http.StatusForbidden)
				return
			}
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'")
		next.ServeHTTP(w, r)
	})
}

// IsLoopbackHost reports whether a host or host:port names this machine.
func IsLoopbackHost(hostPort string) bool {
	host := hostPort
	if splitHost, _, err := net.SplitHostPort(hostPort); err == nil {
		host = splitHost
	}
	host = strings.Trim(host, "[]")
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}
