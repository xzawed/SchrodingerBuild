package main

import (
	"fmt"

	"example.com/sample/greet"
)

func main() {
	g := greet.New("world")
	fmt.Println(g.Message())
}
