export async function stubGoogleMaps(page) {
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const url = req.url();
    if (url.includes('maps.googleapis.com') || url.includes('maps.gstatic.com')) {
      return req.abort();
    }
    return req.continue();
  });
}
