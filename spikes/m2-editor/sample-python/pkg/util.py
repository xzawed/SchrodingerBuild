class Greeter:
    """Builds greeting messages."""

    def __init__(self, name: str) -> None:
        self.name = name

    def message(self) -> str:
        return f"Hello, {self.name.strip()}!"

    def shout(self) -> str:
        return self.message().upper()
