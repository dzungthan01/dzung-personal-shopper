package dashboard

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/dzungthan01/dzung-personal-shopper/internal/detect"
	"github.com/dzungthan01/dzung-personal-shopper/internal/mcpserver"
	"github.com/dzungthan01/dzung-personal-shopper/internal/model"
	"github.com/dzungthan01/dzung-personal-shopper/internal/source"
	"github.com/dzungthan01/dzung-personal-shopper/internal/source/manual"
	"github.com/dzungthan01/dzung-personal-shopper/internal/store"
)

// failingSource stands in for Shopify and fails the test if anything reaches it.
type failingSource struct{ t *testing.T }

func (s failingSource) Name() string { return "shopify" }
func (s failingSource) Fetch(context.Context, string) (*model.Snapshot, error) {
	s.t.Error("demo fetch reached the network fallback")
	return nil, errors.New("network disabled in tests")
}

// newDashboard serves a seeded demo database through a real MCP session.
func newDashboard(t *testing.T) (*httptest.Server, *store.Store) {
	t.Helper()
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "shopper.db")
	database, err := store.Open(path)
	require.NoError(t, err)
	t.Cleanup(func() { database.Close() })
	require.NoError(t, Seed(ctx, database, time.Now().UTC()))

	server := mcpserver.New("test", mcpserver.Dependencies{
		Detector: detect.New(nil, ""),
		Store:    database,
		Sources:  source.NewRegistry(NewDemoSource(failingSource{t}), manual.New()),
	})
	clientTransport, serverTransport := mcp.NewInMemoryTransports()
	_, err = server.Connect(ctx, serverTransport, nil)
	require.NoError(t, err)
	session, err := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "1"}, nil).Connect(ctx, clientTransport, nil)
	require.NoError(t, err)
	t.Cleanup(func() { session.Close() })

	handler, err := Handler(Config{Session: session, Store: database, DatabasePath: path, Version: "test", Demo: true})
	require.NoError(t, err)
	httpServer := httptest.NewServer(handler)
	t.Cleanup(httpServer.Close)
	return httpServer, database
}

func postTool(t *testing.T, server *httptest.Server, name, body string) (*http.Response, callResponse) {
	t.Helper()
	response, err := http.Post(server.URL+"/api/tools/"+name, "application/json", strings.NewReader(body))
	require.NoError(t, err)
	defer response.Body.Close()
	var decoded callResponse
	require.NoError(t, json.NewDecoder(response.Body).Decode(&decoded))
	return response, decoded
}

func TestCallToolReturnsStructuredOutput(t *testing.T) {
	server, _ := newDashboard(t)

	response, result := postTool(t, server, "list_items", `{}`)
	require.Equal(t, http.StatusOK, response.StatusCode)
	assert.True(t, result.OK, result.Error)

	output, ok := result.Result.(map[string]any)
	require.True(t, ok, "result is %T", result.Result)
	activeDemoItems := 0
	for _, product := range demoCatalog {
		if !product.archived {
			activeDemoItems++
		}
	}
	assert.Equal(t, float64(activeDemoItems), output["count"])
}

func TestCallToolReportsToolRefusal(t *testing.T) {
	server, _ := newDashboard(t)

	response, result := postTool(t, server, "record_snapshot", `{"item_id":1,"price_cents":0,"currency":"USD","available":true}`)
	assert.Equal(t, http.StatusOK, response.StatusCode, "a refusal is a tool result, not an HTTP failure")
	assert.False(t, result.OK)
	assert.Contains(t, result.Error, "price_cents must be positive")
}

func TestCheckItemUsesDemoSourceOffline(t *testing.T) {
	server, _ := newDashboard(t)

	_, result := postTool(t, server, "check_item", `{"item_id":1}`)
	require.True(t, result.OK, result.Error)
	output := result.Result.(map[string]any)
	assert.Greater(t, output["price_cents"], float64(0))
	assert.NotEmpty(t, output["message"])
}

func TestCallToolUnknownTool(t *testing.T) {
	server, _ := newDashboard(t)

	response, err := http.Post(server.URL+"/api/tools/delete_everything", "application/json", strings.NewReader(`{}`))
	require.NoError(t, err)
	defer response.Body.Close()
	assert.Equal(t, http.StatusNotFound, response.StatusCode)
}

func TestCallToolRequiresJSON(t *testing.T) {
	server, _ := newDashboard(t)

	response, err := http.Post(server.URL+"/api/tools/list_items", "text/plain", strings.NewReader(`{}`))
	require.NoError(t, err)
	defer response.Body.Close()
	assert.Equal(t, http.StatusUnsupportedMediaType, response.StatusCode)
}

func TestRejectsCrossOriginWrite(t *testing.T) {
	server, _ := newDashboard(t)

	request, err := http.NewRequest(http.MethodPost, server.URL+"/api/tools/archive_item", strings.NewReader(`{"item_id":1}`))
	require.NoError(t, err)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Origin", "https://attacker.example")
	response, err := http.DefaultClient.Do(request)
	require.NoError(t, err)
	defer response.Body.Close()
	assert.Equal(t, http.StatusForbidden, response.StatusCode)

	_, listed := postTool(t, server, "list_items", `{}`)
	assert.NotEqual(t, float64(0), listed.Result.(map[string]any)["count"], "nothing was archived")
}

func TestRejectsNonLoopbackHost(t *testing.T) {
	server, _ := newDashboard(t)

	request, err := http.NewRequest(http.MethodGet, server.URL+"/api/meta", nil)
	require.NoError(t, err)
	request.Host = "rebound.attacker.example:8765"
	response, err := http.DefaultClient.Do(request)
	require.NoError(t, err)
	defer response.Body.Close()
	assert.Equal(t, http.StatusForbidden, response.StatusCode)
}

func TestListToolsExposesEverySchema(t *testing.T) {
	server, _ := newDashboard(t)

	response, err := http.Get(server.URL + "/api/tools")
	require.NoError(t, err)
	defer response.Body.Close()
	var body struct {
		Tools []toolDescription `json:"tools"`
	}
	require.NoError(t, json.NewDecoder(response.Body).Decode(&body))

	names := make([]string, 0, len(body.Tools))
	for _, tool := range body.Tools {
		names = append(names, tool.Name)
		assert.NotNil(t, tool.InputSchema, tool.Name)
		assert.NotEmpty(t, tool.Description, tool.Name)
	}
	assert.ElementsMatch(t, mcpserver.ToolNames(), names)
}

func TestServesPageAndStats(t *testing.T) {
	server, _ := newDashboard(t)

	page, err := http.Get(server.URL + "/")
	require.NoError(t, err)
	defer page.Body.Close()
	assert.Equal(t, http.StatusOK, page.StatusCode)
	assert.Contains(t, page.Header.Get("Content-Security-Policy"), "script-src 'self'")

	statsResponse, err := http.Get(server.URL + "/api/stats")
	require.NoError(t, err)
	defer statsResponse.Body.Close()
	var stats struct {
		Observations int `json:"observations"`
		Watcher      struct {
			Runs7Days     int `json:"runs_7d"`
			Failures7Days int `json:"failures_7d"`
		} `json:"watcher"`
	}
	require.NoError(t, json.NewDecoder(statsResponse.Body).Decode(&stats))
	assert.Greater(t, stats.Observations, 50)
	assert.Equal(t, 1, stats.Watcher.Failures7Days)
}

func TestSeedRaisesAlertsInEveryState(t *testing.T) {
	_, database := newDashboard(t)
	ctx := context.Background()

	alerts, err := database.ListAlerts(ctx, false, 0)
	require.NoError(t, err)
	kinds := map[model.AlertKind]bool{}
	var read, unread, unpushed int
	for _, alert := range alerts {
		kinds[alert.Kind] = true
		if alert.ReadAt != nil {
			read++
		} else {
			unread++
		}
		if !alert.Notified() {
			unpushed++
		}
	}
	assert.Len(t, kinds, 4, "every alert kind appears")
	assert.Positive(t, read)
	assert.Positive(t, unread)
	assert.Positive(t, unpushed)
}

func TestIsLoopbackHost(t *testing.T) {
	for _, host := range []string{"localhost", "localhost:8765", "127.0.0.1:8765", "[::1]:8765", "::1"} {
		assert.True(t, IsLoopbackHost(host), host)
	}
	for _, host := range []string{"0.0.0.0:8765", "192.168.1.5:8765", "example.com", "localhost.example.com:80", ""} {
		assert.False(t, IsLoopbackHost(host), host)
	}
}
