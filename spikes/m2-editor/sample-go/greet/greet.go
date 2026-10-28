package greet

import "strings"

// Greeter builds greeting messages.
type Greeter struct {
	name string
}

// New returns a Greeter for name.
func New(name string) *Greeter {
	return &Greeter{name: name}
}

// Message returns the greeting text.
func (g *Greeter) Message() string {
	return "Hello, " + strings.TrimSpace(g.name) + "!"
}

// Shout returns the greeting in upper case.
func (g *Greeter) Shout() string {
	return strings.ToUpper(g.Message())
}
