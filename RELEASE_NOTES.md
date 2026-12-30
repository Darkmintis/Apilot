Apilot 0.4.0

- Share endpoints between your web and app repositories: give both one git address and they stay in sync
- Fewer false alarms: accept a response once, and a field it had missing or null stays optional
- Accepting a response no longer forgets the type of that field, so real breaks are still caught
- A whole number arriving as a decimal is now a warning, not a breaking change
