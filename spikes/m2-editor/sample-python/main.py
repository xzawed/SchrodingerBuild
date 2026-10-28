from pkg.util import Greeter


def main() -> None:
    g = Greeter("world")
    print(g.message())


if __name__ == "__main__":
    main()
