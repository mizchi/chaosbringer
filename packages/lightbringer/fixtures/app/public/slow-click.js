// A click handler that blocks the main thread for 200 ms, in its own named
// function and file, so LoAF script attribution can name it.
function slowClickHandler() {
  const t0 = performance.now();
  while (performance.now() - t0 < 200) {
    /* busy */
  }
  document.getElementById("out").textContent = "clicked";
}
document.getElementById("slow").addEventListener("click", slowClickHandler);
