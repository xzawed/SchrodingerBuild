package m3b;

import static org.junit.jupiter.api.Assertions.assertEquals;

import org.junit.jupiter.api.Test;

class AppTest {
  @Test
  void computesTheAnswer() {
    assertEquals(42, App.compute());
  }
}
