import attrs


def add(a, b):
    return a + b


@attrs.define
class Note:
    text: str
