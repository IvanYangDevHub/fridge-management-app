namespace FreshDays;

/// <summary>
/// The Gemini settings, from <c>Gemini__ApiKey</c> and <c>Gemini__Model</c>. Without a key the service still starts and
/// only AI recognition is unavailable.
/// </summary>
internal sealed record GeminiSettings(string? ApiKey, string Model)
{
    public const string DefaultModel = "gemini-3.8-flash";

    public bool Available => !string.IsNullOrWhiteSpace(ApiKey);

    public static GeminiSettings From(IConfiguration configuration) => new(
        configuration["Gemini:ApiKey"]?.Trim(),
        configuration["Gemini:Model"] is { } model && !string.IsNullOrWhiteSpace(model) ? model.Trim() : DefaultModel);

    /// <summary>Keeps the key out of logs and exception messages that print the record.</summary>
    public override string ToString() => $"GeminiSettings {{ Available = {Available}, Model = {Model} }}";
}
