/* Compile-time proof of the wasm32 CLAP struct layouts the JS host hard-codes.
 * Build: clang --target=wasm32 -ffreestanding -fsyntax-only -I../third_party/clap/include layout-check.c
 * A failed _Static_assert means the host's DataView offsets are wrong. */
#include <stddef.h>
#include <clap/clap.h>
#include <clap/ext/draft/webview.h>
#define EQ(expr, n) _Static_assert((expr) == (n), #expr " == " #n)
EQ(sizeof(void *), 4);
EQ(sizeof(clap_version_t), 12);
EQ(sizeof(clap_plugin_entry_t), 24);
EQ(offsetof(clap_plugin_entry_t, init), 12);
EQ(offsetof(clap_plugin_entry_t, deinit), 16);
EQ(offsetof(clap_plugin_entry_t, get_factory), 20);
EQ(sizeof(clap_plugin_factory_t), 12);
EQ(sizeof(clap_plugin_descriptor_t), 48);
EQ(offsetof(clap_plugin_descriptor_t, id), 12);
EQ(offsetof(clap_plugin_descriptor_t, features), 44);
EQ(sizeof(clap_plugin_t), 48);
EQ(offsetof(clap_plugin_t, init), 8);
EQ(offsetof(clap_plugin_t, destroy), 12);
EQ(offsetof(clap_plugin_t, activate), 16);
EQ(offsetof(clap_plugin_t, deactivate), 20);
EQ(offsetof(clap_plugin_t, start_processing), 24);
EQ(offsetof(clap_plugin_t, stop_processing), 28);
EQ(offsetof(clap_plugin_t, reset), 32);
EQ(offsetof(clap_plugin_t, process), 36);
EQ(offsetof(clap_plugin_t, get_extension), 40);
EQ(offsetof(clap_plugin_t, on_main_thread), 44);
EQ(sizeof(clap_host_t), 48);
EQ(offsetof(clap_host_t, host_data), 12);
EQ(offsetof(clap_host_t, get_extension), 32);
EQ(offsetof(clap_host_t, request_callback), 44);
EQ(sizeof(clap_process_t), 40);
EQ(offsetof(clap_process_t, frames_count), 8);
EQ(offsetof(clap_process_t, transport), 12);
EQ(offsetof(clap_process_t, audio_inputs), 16);
EQ(offsetof(clap_process_t, audio_outputs), 20);
EQ(offsetof(clap_process_t, audio_inputs_count), 24);
EQ(offsetof(clap_process_t, audio_outputs_count), 28);
EQ(offsetof(clap_process_t, in_events), 32);
EQ(offsetof(clap_process_t, out_events), 36);
EQ(sizeof(clap_audio_buffer_t), 24);
EQ(offsetof(clap_audio_buffer_t, channel_count), 8);
EQ(offsetof(clap_audio_buffer_t, constant_mask), 16);
EQ(sizeof(clap_event_header_t), 16);
EQ(sizeof(clap_event_note_t), 40);
EQ(offsetof(clap_event_note_t, velocity), 32);
EQ(sizeof(clap_event_param_value_t), 48);
EQ(offsetof(clap_event_param_value_t, value), 40);
EQ(sizeof(clap_event_midi_t), 24);
EQ(offsetof(clap_event_midi_t, data), 18);
EQ(sizeof(clap_input_events_t), 12);
EQ(sizeof(clap_output_events_t), 8);
EQ(sizeof(clap_istream_t), 8);
EQ(sizeof(clap_ostream_t), 8);
EQ(sizeof(clap_param_info_t), 1320);
EQ(offsetof(clap_param_info_t, name), 12);
EQ(offsetof(clap_param_info_t, module), 268);
EQ(offsetof(clap_param_info_t, min_value), 1296);
EQ(offsetof(clap_param_info_t, default_value), 1312);
EQ(sizeof(clap_plugin_params_t), 24);
EQ(sizeof(clap_audio_port_info_t), 276);
EQ(offsetof(clap_audio_port_info_t, flags), 260);
EQ(offsetof(clap_audio_port_info_t, channel_count), 264);
EQ(offsetof(clap_audio_port_info_t, port_type), 268);
EQ(offsetof(clap_audio_port_info_t, in_place_pair), 272);
EQ(sizeof(clap_note_port_info_t), 268);
EQ(offsetof(clap_note_port_info_t, name), 12);
EQ(sizeof(clap_plugin_state_t), 8);
EQ(sizeof(clap_plugin_webview_t), 12);
EQ(sizeof(clap_host_webview_t), 4);
int main_unused;
