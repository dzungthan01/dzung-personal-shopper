package dashboard

import (
	"context"
	"fmt"
	"math/rand/v2"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/dzungthan01/dzung-personal-shopper/internal/model"
	"github.com/dzungthan01/dzung-personal-shopper/internal/source"
	"github.com/dzungthan01/dzung-personal-shopper/internal/store"
)

// phase is a stretch of a demo product's history, starting daysAgo days back.
type phase struct {
	daysAgo        int
	priceCents     int64
	compareCents   int64 // 0 when not on sale
	available      bool
	variantInStock bool
}

type demoProduct struct {
	brand     string
	url       string
	title     string
	variant   string // "" tracks any variant
	sizes     []string
	currency  string
	manual    bool
	archived  bool
	everyDays int     // reading interval
	phases    []phase // oldest first
}

// demoCatalog is a made-up wishlist with enough history to fill every chart.
var demoCatalog = []demoProduct{
	{
		brand: "Everlane", url: "https://www.everlane.com/products/womens-cashmere-crew-oatmeal",
		title: "The Cashmere Crew -- Oatmeal", variant: "Oatmeal / M", sizes: []string{"XS", "S", "M", "L"},
		currency: "USD", everyDays: 2,
		phases: []phase{
			{75, 14500, 0, true, true},
			{40, 11600, 14500, true, true},
			{12, 9800, 14500, true, true},
		},
	},
	{
		brand: "Cuyana", url: "https://www.cuyana.com/products/classic-easy-tote-black",
		title: "Classic Easy Tote -- Black", currency: "USD", everyDays: 2,
		phases: []phase{
			{60, 24800, 0, true, true},
			{30, 24800, 0, false, false},
			{6, 24800, 0, true, true},
		},
	},
	{
		brand: "Girlfriend Collective", url: "https://girlfriend.com/products/float-seamless-high-rise-legging-moss",
		title: "FLOAT Seamless High-Rise Legging -- Moss", variant: "Moss / S", sizes: []string{"XS", "S", "M", "L", "XL"},
		currency: "USD", everyDays: 2,
		phases: []phase{
			{70, 7800, 0, true, true},
			{50, 7800, 0, true, false},
			{20, 6200, 7800, true, false},
			{9, 6200, 7800, true, true},
			{3, 7800, 0, true, true},
		},
	},
	{
		brand: "Marine Layer", url: "https://www.marinelayer.com/products/signature-crew-heather-grey",
		title: "Signature Crew -- Heather Grey", variant: "Heather Grey / L", sizes: []string{"S", "M", "L", "XL"},
		currency: "USD", everyDays: 2,
		phases: []phase{
			{80, 6800, 0, true, true},
			{25, 5400, 6800, true, true},
			{1, 4800, 6800, true, true},
		},
	},
	{
		brand: "Rails", url: "https://www.rails.com/products/josephine-shirt-ivory",
		title: "Josephine Shirt -- Ivory", variant: "Ivory / S", sizes: []string{"XS", "S", "M", "L"},
		currency: "USD", everyDays: 3,
		phases: []phase{
			{55, 19800, 0, true, false},
			{15, 21800, 0, true, false},
		},
	},
	{
		brand: "Outdoor Voices", url: "https://www.outdoorvoices.com/products/exercise-dress-rosewood",
		title: "The Exercise Dress -- Rosewood", variant: "Rosewood / M", sizes: []string{"XS", "S", "M", "L"},
		currency: "USD", everyDays: 2,
		phases: []phase{
			{65, 10000, 0, true, true},
			{45, 7000, 10000, true, true},
			{18, 10000, 0, true, true},
		},
	},
	{
		brand: "Sezane", url: "https://www.sezane.com/fr/product/gaspard-cardigan/ecru",
		title: "Gaspard Cardigan -- Ecru", variant: "M", sizes: []string{"XS", "S", "M", "L"},
		currency: "EUR", manual: true, everyDays: 10,
		phases: []phase{
			{58, 13500, 0, true, true},
			{28, 11500, 13500, true, true},
		},
	},
	{
		brand: "Quince", url: "https://www.quince.com/women/mongolian-cashmere-fisherman-sweater",
		title: "Mongolian Cashmere Fisherman Sweater", variant: "S",
		currency: "USD", manual: true, everyDays: 0,
	},
	{
		brand: "Brooklinen", url: "https://www.brooklinen.com/products/luxe-core-sheet-set-queen",
		title: "Luxe Sateen Core Sheet Set -- Queen", currency: "USD", archived: true, everyDays: 4,
		phases: []phase{
			{90, 22900, 0, true, true},
			{50, 18300, 22900, true, true},
		},
	},
}

// Seed fills an empty database with the demo wishlist: items, price history,
// the alerts the watcher would have raised, and two weeks of watcher runs.
func Seed(ctx context.Context, database *store.Store, now time.Time) error {
	day := 24 * time.Hour
	for _, product := range demoCatalog {
		host := hostOf(product.url)
		platform, sourceName := "shopify", "shopify"
		if product.manual {
			platform, sourceName = "unknown", "manual"
		}
		brand := &model.Brand{
			Name: product.brand, Slug: slug(product.brand), Domain: host,
			Platform: platform, Currency: product.currency,
		}
		brandID, err := database.UpsertBrand(ctx, brand)
		if err != nil {
			return err
		}

		addedDaysAgo := 7
		if len(product.phases) > 0 {
			addedDaysAgo = product.phases[0].daysAgo
		}
		item := &model.Item{
			URL: product.url, BrandID: &brandID, Source: sourceName, Title: product.title,
			Variant: product.variant, AddedAt: now.Add(-time.Duration(addedDaysAgo) * day),
		}
		if _, err := database.AddItem(ctx, item); err != nil {
			return err
		}

		if err := seedHistory(ctx, database, product, item.ID, now); err != nil {
			return err
		}
		if product.archived {
			if err := database.ArchiveItem(ctx, item.ID); err != nil {
				return err
			}
		}
	}
	return seedWatcherRuns(ctx, database, now)
}

func seedHistory(ctx context.Context, database *store.Store, product demoProduct, itemID int64, now time.Time) error {
	if len(product.phases) == 0 {
		return nil
	}
	day := 24 * time.Hour
	var previous *phase
	for daysAgo := product.phases[0].daysAgo; daysAgo >= 0; daysAgo -= product.everyDays {
		current := phaseAt(product.phases, daysAgo)
		fetchedAt := now.Add(-time.Duration(daysAgo)*day - 2*time.Hour)

		observation := product.observation(itemID, current)
		observation.FetchedAt = fetchedAt
		if _, err := database.AddObservation(ctx, observation); err != nil {
			return err
		}
		if previous != nil && !product.manual {
			if err := seedAlerts(ctx, database, product, itemID, *previous, current, daysAgo, fetchedAt); err != nil {
				return err
			}
		}
		previous = &current
	}
	return nil
}

func phaseAt(phases []phase, daysAgo int) phase {
	current := phases[0]
	for _, candidate := range phases {
		if candidate.daysAgo >= daysAgo {
			current = candidate
		}
	}
	return current
}

func (p demoProduct) observation(itemID int64, current phase) *model.Observation {
	observation := &model.Observation{
		ItemID: itemID, PriceCents: current.priceCents,
		Currency: p.currency, Available: current.available,
	}
	if current.compareCents > current.priceCents {
		compare := current.compareCents
		observation.CompareCents = &compare
	}
	colour := ""
	if before, _, found := strings.Cut(p.variant, " / "); found {
		colour = before
	}
	for _, size := range p.sizes {
		name := size
		if colour != "" {
			name = colour + " / " + size
		}
		available := current.available
		if strings.EqualFold(name, p.variant) {
			available = available && current.variantInStock
		}
		observation.Variants = append(observation.Variants, model.Variant{
			Name: name, Size: size, Available: available, PriceCents: current.priceCents,
		})
	}
	return observation
}

// seedAlerts raises what the watcher's rules would on this transition. Older
// alerts are pushed and read; the newest is still waiting to be pushed.
func seedAlerts(ctx context.Context, database *store.Store, product demoProduct, itemID int64,
	previous, current phase, daysAgo int, createdAt time.Time) error {
	payload := model.AlertPayload{
		Title: product.title, URL: product.url, Currency: product.currency, Variant: product.variant,
		PriceCents: current.priceCents, PreviousCents: previous.priceCents, CompareCents: current.compareCents,
	}
	var kinds []model.AlertKind
	if current.priceCents < previous.priceCents {
		kinds = append(kinds, model.AlertPriceDrop)
	}
	if current.compareCents > current.priceCents && previous.compareCents <= previous.priceCents {
		kinds = append(kinds, model.AlertSaleStarted)
	}
	if current.available && !previous.available {
		kinds = append(kinds, model.AlertBackInStock)
	} else if product.variant != "" && current.variantInStock && !previous.variantInStock {
		kinds = append(kinds, model.AlertVariantBack)
	}

	for _, kind := range kinds {
		alert := &model.Alert{
			ItemID: itemID, Kind: kind, Payload: payload, CreatedAt: createdAt,
			DedupeKey: fmt.Sprintf("demo:%d:%s:%d", itemID, kind, daysAgo),
		}
		id, created, err := database.AddAlert(ctx, alert)
		if err != nil || !created {
			return err
		}
		if daysAgo > 2 {
			if err := database.MarkNotified(ctx, []int64{id}); err != nil {
				return err
			}
		}
		if daysAgo > 10 {
			if _, err := database.AckAlerts(ctx, []int64{id}); err != nil {
				return err
			}
		}
	}
	return nil
}

func seedWatcherRuns(ctx context.Context, database *store.Store, now time.Time) error {
	for daysAgo := 13; daysAgo >= 0; daysAgo-- {
		startedAt := now.Add(-time.Duration(daysAgo)*24*time.Hour - 2*time.Hour)
		id, err := database.StartWatcherRun(ctx, startedAt)
		if err != nil {
			return err
		}
		finishedAt := startedAt.Add(9 * time.Second)
		run := store.WatcherRun{ID: id, FinishedAt: &finishedAt, ItemsChecked: 6}
		if daysAgo == 4 {
			run.ItemsChecked, run.ItemsFailed = 6, 6
			run.ErrorSummary = "all 6 items failed; see the watcher log for reasons"
		}
		if err := database.FinishWatcherRun(ctx, run); err != nil {
			return err
		}
	}
	return nil
}

// DemoSource answers for the demo catalog's Shopify items without network I/O,
// nudging prices and stock on each fetch so check_item has something to report.
// Any other URL goes to fallback, the real Shopify source.
type DemoSource struct {
	fallback source.Source
	mutex    sync.Mutex
	random   *rand.Rand
	current  map[string]phase
}

// NewDemoSource wraps fallback, which must be the Shopify source.
func NewDemoSource(fallback source.Source) *DemoSource {
	current := map[string]phase{}
	for _, product := range demoCatalog {
		if !product.manual && len(product.phases) > 0 {
			current[product.url] = product.phases[len(product.phases)-1]
		}
	}
	return &DemoSource{fallback: fallback, random: rand.New(rand.NewPCG(7, 11)), current: current}
}

// Name is the fallback's name, so demo items resolve to this source.
func (s *DemoSource) Name() string { return s.fallback.Name() }

// Fetch returns a synthetic snapshot for demo URLs.
func (s *DemoSource) Fetch(ctx context.Context, rawURL string) (*model.Snapshot, error) {
	product, ok := demoProductFor(rawURL)
	if !ok {
		return s.fallback.Fetch(ctx, rawURL)
	}

	s.mutex.Lock()
	current := s.current[product.url]
	fullPrice := product.phases[0].priceCents
	switch roll := s.random.IntN(100); {
	case roll < 35:
		dropped := current.priceCents * int64(85+s.random.IntN(10)) / 100
		current.priceCents = max(dropped/100*100, fullPrice/2)
		current.compareCents = fullPrice
	case roll < 45:
		current.priceCents, current.compareCents = fullPrice, 0
	case roll < 60:
		current.variantInStock = !current.variantInStock
	}
	s.current[product.url] = current
	s.mutex.Unlock()

	observation := product.observation(0, current)
	snapshot := &model.Snapshot{
		FetchedAt: time.Now().UTC(), Brand: product.brand, Title: product.title,
		Currency: product.currency, PriceCents: current.priceCents,
		Available: current.available, Variants: observation.Variants,
	}
	if current.compareCents > current.priceCents {
		snapshot.CompareCents = current.compareCents
	}
	return snapshot, nil
}

func demoProductFor(rawURL string) (demoProduct, bool) {
	for _, product := range demoCatalog {
		if product.url == rawURL && !product.manual && len(product.phases) > 0 {
			return product, true
		}
	}
	return demoProduct{}, false
}

func hostOf(rawURL string) string {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return ""
	}
	return parsed.Hostname()
}

func slug(name string) string {
	var builder strings.Builder
	for _, character := range strings.ToLower(name) {
		if (character >= 'a' && character <= 'z') || (character >= '0' && character <= '9') {
			builder.WriteRune(character)
		}
	}
	return builder.String()
}
