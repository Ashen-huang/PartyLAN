package sfu

import (
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	voicesfuauth "PartyLAN/server/voice-sfu/internal/auth"
	"github.com/gorilla/websocket"
	"github.com/pion/webrtc/v4"
)

func webToken(t *testing.T, room, participant string) string {
	now := time.Now().Unix()
	return buildToken(t, "test-secret", voicesfuauth.Claims{Audience: "voice-sfu", Room: room, ParticipantID: participant, ClientType: "web", IssuedAt: now, ExpiresAt: now + 60, TokenID: "web-test"})
}

func readWebSignal(t *testing.T, c *websocket.Conn, kind string) wireSignal {
	t.Helper()
	_ = c.SetReadDeadline(time.Now().Add(7 * time.Second))
	for {
		var signal wireSignal
		if err := c.ReadJSON(&signal); err != nil {
			t.Fatal(err)
		}
		if signal.Type == kind {
			return signal
		}
	}
}

func TestWebHandshakeOriginAuthTimeoutAndAdmission(t *testing.T) {
	var calls atomic.Int32
	s, err := NewServer(Config{Secret: []byte("test-secret"), WebOrigins: []string{"https://partylan.test"}, WebAuthTimeout: 100 * time.Millisecond, PeerFactory: func() (PeerConnection, error) { calls.Add(1); return webrtc.NewPeerConnection(webrtc.Configuration{}) }})
	if err != nil {
		t.Fatal(err)
	}
	h := httptest.NewServer(s.Handler())
	defer h.Close()
	url := websocketURL(h.URL) + "/web"
	for _, origin := range []string{"", "https://evil.test", "https://partylan.test.evil.test"} {
		c, response, err := websocket.DefaultDialer.Dial(url, http.Header{"Origin": []string{origin}})
		if c != nil {
			c.Close()
		}
		if err == nil || response == nil || response.StatusCode != 403 {
			t.Fatalf("origin %q accepted", origin)
		}
		response.Body.Close()
	}
	dial := func() *websocket.Conn {
		c, _, err := websocket.DefaultDialer.Dial(url, http.Header{"Origin": []string{"https://partylan.test"}})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		return c
	}
	c := dial()
	_ = c.SetReadDeadline(time.Now().Add(time.Second))
	if _, _, err := c.ReadMessage(); err == nil {
		t.Fatal("pending authentication did not time out")
	}
	for _, frame := range []map[string]any{
		{"type": "auth", "token": currentToken(t, "r", "native")},
		{"type": "auth", "token": webToken(t, "r", "web"), "unexpected": true},
		{"type": "answer", "token": webToken(t, "r", "web")},
	} {
		c = dial()
		c.WriteJSON(frame)
		_ = c.SetReadDeadline(time.Now().Add(time.Second))
		for {
			if _, _, err := c.ReadMessage(); err != nil {
				break
			}
		}
	}
	if calls.Load() != 0 {
		t.Fatal("unauthenticated peer allocated")
	}
	if rooms, peers := s.registry.Counts(); rooms != 0 || peers != 0 {
		t.Fatal("unauthenticated member admitted")
	}
	c = dial()
	c.WriteJSON(map[string]any{"type": "auth", "token": webToken(t, "r", "web")})
	if offer := readWebSignal(t, c, "offer"); offer.Revision != 1 {
		t.Fatal("missing initial offer")
	}
	roster := readWebSignal(t, c, "members")
	if len(roster.Members) != 1 || !roster.Members[0].Muted || roster.Members[0].TrackID != trackID("web") {
		t.Fatalf("bad roster: %+v", roster)
	}
	c.WriteJSON(wireSignal{Type: "client-state", Muted: false, Deafened: true})
	roster = readWebSignal(t, c, "members")
	if roster.Members[0].Muted || !roster.Members[0].Deafened {
		t.Fatal("state not synchronized")
	}
	c.WriteJSON(wireSignal{Type: "auth-refresh", Token: webToken(t, "other-room", "web")})
	if value := readWebSignal(t, c, "error"); value.Code != "voice_unauthorized" {
		t.Fatal(value.Code)
	}
}

func TestWebPendingAuthenticationIsBounded(t *testing.T) {
	s, _ := NewServer(Config{Secret: []byte("test-secret"), WebOrigins: []string{"https://partylan.test"}})
	for i := 0; i < cap(s.pendingWebAuth); i++ {
		s.pendingWebAuth <- struct{}{}
	}
	r := httptest.NewRequest("GET", "http://voice/ws/web", nil)
	r.Header.Set("Origin", "https://partylan.test")
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	if w.Code != 503 {
		t.Fatalf("status %d", w.Code)
	}
}

func TestWebRenewalReminderAndNativeProtocolCompatibility(t *testing.T) {
	s, _ := NewServer(Config{Secret: []byte("test-secret"), WebOrigins: []string{"https://partylan.test"}})
	h := httptest.NewServer(s.Handler())
	defer h.Close()
	native, _, err := websocket.DefaultDialer.Dial(websocketURL(h.URL), http.Header{"Authorization": []string{"Bearer " + currentToken(t, "r", "native")}})
	if err != nil {
		t.Fatal(err)
	}
	defer native.Close()
	readWebSignal(t, native, "offer")
	readWebSignal(t, native, "state")
	web, _, err := websocket.DefaultDialer.Dial(websocketURL(h.URL)+"/web", http.Header{"Origin": []string{"https://partylan.test"}})
	if err != nil {
		t.Fatal(err)
	}
	defer web.Close()
	web.WriteJSON(wireSignal{Type: "auth", Token: webToken(t, "r", "web")})
	readWebSignal(t, web, "offer")
	roster := readWebSignal(t, web, "members")
	if len(roster.Members) != 2 {
		t.Fatal("native missing from roster")
	}
	for _, m := range roster.Members {
		if m.ParticipantID == "native" && m.StateKnown {
			t.Fatal("native state invented")
		}
	}
	// Legacy readers receive the unchanged state message, never web extensions.
	if value := readWebSignal(t, native, "state"); value.ParticipantCount != 2 || value.Members != nil {
		t.Fatal(value)
	}
	readWebSignal(t, web, "auth-required")
	web.WriteJSON(wireSignal{Type: "auth-refresh", Token: currentToken(t, "r", "web")})
	if value := readWebSignal(t, web, "error"); value.Code != "voice_unauthorized" {
		t.Fatal(value.Code)
	}
}
