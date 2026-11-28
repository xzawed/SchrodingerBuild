package main

import (
	"fmt"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

func add(a, b int) int {
	return a + b
}

func main() {
	answer := 42
	fmt.Println(answer)
	fmt.Println(cases.Title(language.English).String("m3b"))
}
