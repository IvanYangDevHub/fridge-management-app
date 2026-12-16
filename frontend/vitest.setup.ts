// jsdom does not implement scrolling; React Router's ScrollRestoration calls it on every navigation.
if (typeof window !== 'undefined') window.scrollTo = () => {};
