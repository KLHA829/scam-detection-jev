package main

import (
	"context"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"sort"
	"strings"
	"testing"
)

// storeWritesAfterWhatsAppMutation lists every bridge store write that runs after
// a WhatsApp mutation in the same function, with why its failure is safe. A write
// that later decisions need (e.g. poll options for votes) must run before the
// mutation instead, so a failed save sends nothing. Adding a write after a
// mutation fails TestStoreWritesAfterWhatsAppMutationFailClosed until it is
// classified here.
var storeWritesAfterWhatsAppMutation = map[string]string{
	"SendPoll -> DeletePollOptions":                                                                  "runs only when the send surely failed and the caller sends a new poll; a failed delete leaves one extra row in the bounded retention pool",
	"sendAppStatePatchWithKeyLoop -> DeleteBotContactLabel":                                          "a record left behind matches only the removed mutation's value MAC, so it never matches a later name",
	"sendAppStateWithOperationAndInternals -> ClearUnreconciledContact":                              "a failed clear keeps the contact unreconciled, so its saved status stays unknown and it goes to review",
	"sendAppStateWithOperationAndInternals -> MarkUnreconciledContact (via markContactUnreconciled)": "a failed mark invalidates contact sync, so contact authority stays invalid until a full rebuild",
	"setContactLabelWithInternals -> ClearUnreconciledContact":                                       "a failed clear keeps the contact unreconciled, so its saved status stays unknown and it goes to review",
	"setContactLabelWithInternals -> SaveBotContactLabel (via recordBotContactLabelIfUnchanged)":     "an unrecorded bot label reads as a user-saved name, so the sender is treated as saved and only reviewed",
}

func TestStoreWritesAfterWhatsAppMutationFailClosed(t *testing.T) {
	found := scanStoreWritesAfterWhatsAppMutation(t)
	seen := map[string]bool{}
	for _, pair := range found {
		seen[pair] = true
		if strings.Contains(pair, "SavePollOptions") {
			t.Errorf("%s: poll options must be saved before the poll is sent", pair)
			continue
		}
		if storeWritesAfterWhatsAppMutation[pair] == "" {
			t.Errorf("unclassified store write after a WhatsApp mutation: %s (save it before the mutation, or make its failure fail closed and list it)", pair)
		}
	}
	for pair := range storeWritesAfterWhatsAppMutation {
		if !seen[pair] {
			t.Errorf("stale entry %q: no such store write after a WhatsApp mutation", pair)
		}
	}
}

func scanStoreWritesAfterWhatsAppMutation(t *testing.T) []string {
	t.Helper()
	fset := token.NewFileSet()
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	funcs := map[string]*ast.BlockStmt{}
	units := map[string]*ast.BlockStmt{}
	for _, e := range entries {
		name := e.Name()
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(fset, name, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, d := range file.Decls {
			fn, ok := d.(*ast.FuncDecl)
			if !ok || fn.Body == nil || receiverName(fn) == "BridgeStore" {
				continue
			}
			funcs[fn.Name.Name] = fn.Body
			units[fn.Name.Name] = fn.Body
			lit := 0
			ast.Inspect(fn.Body, func(n ast.Node) bool {
				if fl, ok := n.(*ast.FuncLit); ok {
					lit++
					units[fmt.Sprintf("%s.func%d", fn.Name.Name, lit)] = fl.Body
				}
				return true
			})
		}
	}
	type call struct {
		pos  token.Pos
		name string
		recv string
	}
	callsOf := func(body *ast.BlockStmt) []call {
		var out []call
		ast.Inspect(body, func(n ast.Node) bool {
			if fl, ok := n.(*ast.FuncLit); ok && fl.Body != body {
				return false
			}
			ce, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			switch f := ce.Fun.(type) {
			case *ast.SelectorExpr:
				recv := ""
				if inner, ok := f.X.(*ast.SelectorExpr); ok {
					recv = inner.Sel.Name
				} else if id, ok := f.X.(*ast.Ident); ok {
					recv = id.Name
				}
				out = append(out, call{ce.Pos(), f.Sel.Name, recv})
			case *ast.Ident:
				out = append(out, call{ce.Pos(), f.Name, ""})
			}
			return true
		})
		return out
	}
	directMutations := map[string]bool{"sendMessageFn": true, "SendMessage": true, "SendAppState": true, "SendIQ": true, "UpdateBlocklist": true}
	storeWritePrefixes := []string{"Save", "Put", "Set", "Delete", "Clear", "Mark"}
	isStoreWrite := func(c call) bool {
		if c.recv != "store" {
			return false
		}
		for _, p := range storeWritePrefixes {
			if strings.HasPrefix(c.name, p) {
				return true
			}
		}
		return false
	}
	mutates := map[string]bool{}
	writes := map[string]map[string]bool{}
	for changed := true; changed; {
		changed = false
		for name, fn := range funcs {
			for _, c := range callsOf(fn) {
				if (directMutations[c.name] || mutates[c.name] && funcs[c.name] != nil) && !mutates[name] {
					mutates[name], changed = true, true
				}
				if writes[name] == nil {
					writes[name] = map[string]bool{}
				}
				if isStoreWrite(c) && !writes[name][c.name] {
					writes[name][c.name], changed = true, true
				}
				if funcs[c.name] != nil && c.name != name {
					for w := range writes[c.name] {
						if !writes[name][w] {
							writes[name][w], changed = true, true
						}
					}
				}
			}
		}
	}
	found := map[string]bool{}
	for name, fn := range units {
		var first token.Pos
		for _, c := range callsOf(fn) {
			if directMutations[c.name] || (mutates[c.name] && funcs[c.name] != nil) {
				if first == 0 {
					first = c.pos
				}
				continue
			}
			if first == 0 || c.pos < first {
				continue
			}
			if isStoreWrite(c) {
				found[name+" -> "+c.name] = true
			} else if funcs[c.name] != nil {
				for w := range writes[c.name] {
					found[name+" -> "+w+" (via "+c.name+")"] = true
				}
			}
		}
	}
	out := make([]string, 0, len(found))
	for k := range found {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func receiverName(fn *ast.FuncDecl) string {
	if fn.Recv == nil || len(fn.Recv.List) == 0 {
		return ""
	}
	t := fn.Recv.List[0].Type
	if star, ok := t.(*ast.StarExpr); ok {
		t = star.X
	}
	if id, ok := t.(*ast.Ident); ok {
		return id.Name
	}
	return ""
}

func TestMarkContactUnreconciledInvalidatesContactSyncWhenTheMarkCannotBeSaved(t *testing.T) {
	bridge := newLoggedInTestBridge(t, context.Background())
	bridge.mu.Lock()
	bridge.contactsSynced = true
	bridge.mu.Unlock()
	if _, err := bridge.store.db.Exec("DROP TABLE bridge_unreconciled_contacts"); err != nil {
		t.Fatalf("drop unreconciled table: %v", err)
	}
	bridge.markContactUnreconciled(context.Background(), "85261234567@s.whatsapp.net")
	bridge.mu.RLock()
	synced := bridge.contactsSynced
	bridge.mu.RUnlock()
	if synced {
		t.Fatal("contact sync still trusted after the unreconciled mark failed")
	}
}
